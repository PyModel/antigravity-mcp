import { createHash } from "node:crypto";
import path from "node:path";
import type { DelegationRequest } from "./delegation-types.js";
import type { Lane } from "./concurrency.js";
import { InvalidRequestError } from "./failure.js";
import {
  isReusableForIdempotency,
  isTerminalState,
  sameRunRole,
  type RunRecord,
} from "./run-store.js";

/** Normalizes a working directory for equality checks (resolved, case-folded on Windows). */
export function normalizeCwdKey(cwd: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.win32.resolve(cwd).toLowerCase() : path.resolve(cwd);
}

export class DuplicateRunError extends InvalidRequestError {
  constructor(readonly existing: RunRecord) {
    const ageSec = Math.max(0, Math.round((Date.now() - existing.enqueuedAt) / 1000));
    super(
      `Duplicate write run already ${existing.state}: ${existing.runId} ` +
        `(tool: ${existing.tool}, cwd: ${existing.cwd}, elapsed: ${ageSec}s` +
        `${existing.sessionId ? `, session: ${existing.sessionId}` : ""}). ` +
        `Use \`get_run\` with run_id="${existing.runId}" to inspect/wait for it, ` +
        `\`cancel_run\` to stop it, or pass \`allow_duplicate: true\` to intentionally dispatch a second copy.`,
    );
    this.name = "DuplicateRunError";
  }
}

export function computeRunFingerprint(parts: {
  tool: string;
  cwd: string;
  lane: Lane;
  prompt: string;
  conversationId?: string;
  writePaths?: string[];
  outputPath?: string;
  request?: DelegationRequest;
}): string {
  const hash = createHash("sha256");
  hash.update(parts.tool).update("\0");
  hash.update(parts.cwd).update("\0");
  hash.update(parts.lane).update("\0");
  hash.update(parts.conversationId ?? "").update("\0");
  hash.update((parts.writePaths ?? []).slice().sort().join(",")).update("\0");
  hash.update(parts.prompt);
  // Preserve legacy hashes when outputPath is omitted; prompts forbid NUL bytes.
  if (parts.outputPath) hash.update("\0output_path:").update(parts.outputPath);
  const work = hash.digest("hex").slice(0, 24);
  const req = parts.request;
  if (!req?.idempotencyKey) return work;
  // Keep the original work identity for duplicate writers. The versioned suffix
  // binds explicit choices to a key without binding it to mutable model inventory.
  const sorted = (values?: readonly string[]) => (values?.length ? [...values].sort() : undefined);
  const execution = JSON.stringify({
    model: req.model,
    effort: req.effort,
    excludeModelFamilies: sorted(req.excludeModelFamilies),
    differentFamilyFromSession: req.differentFamilyFromSession,
    jsonSchema: req.jsonSchema,
    agent: req.agent,
    project: req.project,
    remoteAgent: req.remoteAgent,
    slashCommands: req.slashCommands,
    sandbox: req.sandbox,
    dirs: sorted(req.dirs),
    referenceDirs: sorted(req.referenceDirs),
    writableDirs: sorted(req.writableDirs),
    writePaths: sorted(req.writePaths),
    writeProfiles: sorted(req.writeProfiles),
    writeScope: req.writeScope,
    backup: req.backup,
    briefPrecedence: req.briefPrecedence,
    promptFile: req.promptFile,
    after: sorted(req.after),
    timeoutSec: req.timeoutSec,
    idleTimeoutSec: req.idleTimeoutSec,
    maxTokens: req.maxTokens,
    maxCacheReadTokens: req.maxCacheReadTokens,
  });
  return work + ":v2:" + createHash("sha256").update(execution).digest("hex").slice(0, 24);
}

export type DuplicateCheckResult<H> =
  | { kind: "reuse-live"; handle: H }
  | { kind: "reuse-saved"; record: RunRecord }
  | { kind: "next-attempt"; attempt: number; priorRunId: string }
  | null;

function isNewerRecord(a: RunRecord, b: RunRecord): boolean {
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt > b.enqueuedAt;
  return (a.attempt ?? 1) > (b.attempt ?? 1);
}

/**
 * The run that carries `rec`'s work now. `follow_up(resume_run_id)` finishes an
 * interrupted run in a new record that has no key, so the keyed record alone
 * says "interrupted" about work that is done. A read-only resume of a write, or
 * one cancelled before it started, does not finish the work and is passed over.
 */
function latestResumeOf(rec: RunRecord, findRun: (runId: string) => RunRecord | null): RunRecord {
  let latest = rec;
  const seen = new Set([rec.runId]);
  for (let id = rec.resumedByRunId; id && !seen.has(id);) {
    seen.add(id);
    const next = findRun(id);
    if (!next) break;
    if (next.lane === rec.lane && isReusableForIdempotency(next)) latest = next;
    id = next.resumedByRunId;
  }
  return latest;
}

/**
 * Resolves idempotency keys and active-write duplicate fingerprints.
 *
 * Active (`queued`/`running`) and `completed` runs are always reused for the
 * same `idempotency_key` (never spawning a second concurrent writer or
 * repeating finished work). When `retryFailed` is true and the latest run for
 * the key ended in `failed`, `timed_out`, or `interrupted`, returns a
 * `next-attempt` marker carrying the incremented attempt number (`AG-26`).
 * A run that was resumed counts with the state of its last resume.
 */
export function resolveDuplicate<H extends { record: RunRecord }>(opts: {
  idempotencyKey?: string;
  retryFailed?: boolean;
  fingerprint?: string;
  legacyFingerprint?: string;
  lane: Lane;
  allowDuplicate?: boolean;
  fanoutParent?: boolean;
  /** Read twice, so a one-shot iterator does not do. */
  live: readonly H[];
  unsaved: Iterable<RunRecord>;
  findSaved: (key: string, role: boolean) => RunRecord | null;
  findRun: (runId: string) => RunRecord | null;
}): DuplicateCheckResult<H> {
  const refuseSecondWriter = () => {
    if (opts.lane !== "write" || !opts.fingerprint || opts.allowDuplicate) return;
    const work = opts.fingerprint.split(":")[0];
    for (const h of opts.live) {
      if (!isTerminalState(h.record.state) && h.record.fingerprint?.split(":")[0] === work) {
        throw new DuplicateRunError(h.record);
      }
    }
  };
  if (opts.idempotencyKey) {
    const role = opts.fanoutParent === true;
    const assertCompatible = (matched: RunRecord) => {
      const accepted = [undefined, opts.fingerprint, opts.legacyFingerprint];
      if (opts.fingerprint && !accepted.includes(matched.fingerprint)) {
        throw new InvalidRequestError(
          `idempotency_key "${opts.idempotencyKey}" is already bound to run ${matched.runId} ` +
            `(${matched.tool} in ${matched.cwd}) with different arguments. Pass a distinct ` +
            `idempotency_key for a different task, or call get_run(run_id="${matched.runId}") ` +
            "to inspect the earlier run.",
        );
      }
    };
    for (const h of opts.live) {
      if (
        h.record.idempotencyKey === opts.idempotencyKey &&
        isReusableForIdempotency(h.record) &&
        sameRunRole(h.record, role)
      ) {
        assertCompatible(h.record);
        return { kind: "reuse-live", handle: h };
      }
    }
    let newestSaved: RunRecord | null = null;
    for (const rec of opts.unsaved) {
      if (
        rec.idempotencyKey === opts.idempotencyKey &&
        isReusableForIdempotency(rec) &&
        sameRunRole(rec, role)
      ) {
        if (!newestSaved || isNewerRecord(rec, newestSaved)) newestSaved = { ...rec };
      }
    }
    const stored = opts.findSaved(opts.idempotencyKey, role);
    if (stored && (!newestSaved || isNewerRecord(stored, newestSaved))) {
      newestSaved = stored;
    }
    if (newestSaved) {
      const latest = latestResumeOf(newestSaved, opts.findRun);
      const canStartNextAttempt =
        opts.retryFailed === true && isTerminalState(latest.state) && latest.state !== "completed";
      if (canStartNextAttempt) {
        refuseSecondWriter();
        return {
          kind: "next-attempt",
          attempt: (newestSaved.attempt ?? 1) + 1,
          priorRunId: latest.runId,
        };
      }
      assertCompatible(newestSaved);
      return { kind: "reuse-saved", record: latest };
    }
  }
  refuseSecondWriter();
  return null;
}
