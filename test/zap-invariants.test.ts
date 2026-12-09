import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Admission, QueueWaitTimeoutError, Semaphore } from "../src/concurrency.js";
import {
  sandboxConfinement,
  sandboxProfile,
  sandboxWriteProfile,
  writableDirCoversRoot,
} from "../src/confine.js";
import { redact } from "../src/egress.js";
import { parseEnvelope } from "../src/envelope.js";
import { ModelRegistry } from "../src/models.js";
import { resolveRoute } from "../src/routing.js";
import { FileRunStore, isValidRunId } from "../src/run-store.js";
import {
  captureFileManifest,
  createPreRunBackup,
  diffFileManifests,
  finalizeBackup,
} from "../src/write-tracker.js";
import { snapshotTree, treeChanged } from "../src/worktree.js";
import { GEMINI4_LISTING } from "./gemini4-fixture.js";
import { testConfig } from "./support.js";

/**
 * Zap Track 1 & Track 2: Deterministic seeded property tests and invariant
 * verification suite (seed: 0x5a415099).
 * Replay: `npx vitest run test/zap-invariants.test.ts`
 */
const SEED = 0x5a415099;

function makeRng(seed = SEED) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    bool: () => next() < 0.5,
  };
}

const temps: string[] = [];
function tempDir(prefix = "agy-inv-"): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Independent reference implementation of redact() without the MAYBE_SECRET prefilter. */
function referenceRedact(text: string): { text: string; count: number } {
  const KNOWN: [string, RegExp][] = [
    ["openai key", /\bsk-[A-Za-z0-9_-]{20,}\b/g],
    ["stripe key", /\b[srp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
    ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
    ["gitlab token", /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
    ["npm token", /\bnpm_[A-Za-z0-9]{30,}\b/g],
    ["aws access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
    ["google api key", /\bAIza[0-9A-Za-z_-]{30,}\b/g],
    ["slack token", /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g],
    ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
    [
      "private key block",
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    ],
  ];
  const URL_CRED = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;
  const ASSIGN =
    /\b([A-Za-z_][A-Za-z0-9_]{0,48}?(?:SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Za-z0-9_]{0,48})(\s*[:=]\s*"?)([^\s"']{8,})/gi;
  let count = 0;
  let out = text;
  for (const [label, re] of KNOWN) {
    out = out.replace(re, () => {
      count++;
      return `[redacted ${label}]`;
    });
  }
  out = out.replace(URL_CRED, (_m, s: string, u: string) => {
    count++;
    return `${s}${u}:[redacted]@`;
  });
  out = out.replace(ASSIGN, (_m, n: string, sep: string) => {
    count++;
    return `${n}${sep}[redacted]`;
  });
  return { text: out, count };
}

/** Independent split-based reference oracle for parseEnvelope(). */
function referenceParseEnvelope(stdout: string) {
  const numOrZero = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const project = (r: Record<string, unknown>) => {
    if (typeof r.status !== "string") return null;
    const u = (
      r.usage && typeof r.usage === "object" && !Array.isArray(r.usage) ? r.usage : undefined
    ) as Record<string, unknown> | undefined;
    const usageKnown = Boolean(
      u &&
      [
        "input_tokens",
        "output_tokens",
        "thinking_tokens",
        "cache_read_tokens",
        "total_tokens",
      ].every((k) => typeof u[k] === "number" && Number.isFinite(u[k]) && (u[k] as number) >= 0),
    );
    return {
      status: r.status,
      response: typeof r.response === "string" ? r.response : "",
      error: typeof r.error === "string" && r.error ? r.error : undefined,
      conversationId:
        typeof r.conversation_id === "string" && r.conversation_id ? r.conversation_id : undefined,
      numTurns: numOrZero(r.num_turns),
      usageKnown,
      totalTokens: numOrZero(u?.total_tokens),
    };
  };
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const o = JSON.parse(trimmed) as Record<string, unknown>;
      if (o && typeof o === "object") {
        if (typeof o.event === "string" && o.event) {
          if (o.event === "result" && o.result && typeof o.result === "object") {
            const env = project(o.result as Record<string, unknown>);
            if (env) return env;
          }
        } else {
          const env = project(o);
          if (env) return env;
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

describe("Zap Track 2: Formal invariant proofs & fuzzing (seed 0x5a415099)", () => {
  it("INV-1: dual-lane priority semaphore preserves capacity, lane isolation, priority order & zero leaks across 250 randomized jobs", async () => {
    const rng = makeRng(SEED);
    for (let trial = 0; trial < 10; trial++) {
      const limit = rng.int(1, 5);
      const writeLimit = rng.int(1, limit);
      const sem = new Semaphore(limit, { maxWriteConcurrency: writeLimit });

      let activeRead = 0;
      let activeWrite = 0;
      let peakTotal = 0;
      let peakWrite = 0;
      let cancelledExecuted = 0;

      const abortTimers: NodeJS.Timeout[] = [];
      try {
        const jobs = Array.from({ length: 25 }, (_, i) => {
          const lane = rng.bool() ? ("read" as const) : ("write" as const);
          const priority = rng.pick(["high", "normal", "low"] as const);
          const ac = new AbortController();
          const shouldAbort = i > limit && rng.int(0, 5) === 0;
          const waitMs = i > limit && rng.int(0, 6) === 0 ? 5 : undefined;

          if (shouldAbort) abortTimers.push(setTimeout(() => ac.abort(), rng.int(0, 4)));

          return sem
            .run(
              async () => {
                if (ac.signal.aborted) cancelledExecuted++;
                if (lane === "write") activeWrite++;
                else activeRead++;
                peakTotal = Math.max(peakTotal, activeRead + activeWrite);
                peakWrite = Math.max(peakWrite, activeWrite);
                expect(activeRead + activeWrite).toBeLessThanOrEqual(limit);
                expect(activeWrite).toBeLessThanOrEqual(writeLimit);
                expect(activeRead + activeWrite).toBeLessThanOrEqual(sem.inFlight);
                expect(sem.inFlight).toBeLessThanOrEqual(limit);
                await new Promise((r) => setTimeout(r, rng.int(1, 6)));
                if (lane === "write") activeWrite--;
                else activeRead--;
              },
              { lane, priority, signal: ac.signal, queueWaitTimeoutMs: waitMs, id: `j-${i}` },
            )
            .catch((err: unknown) => {
              if (
                err instanceof QueueWaitTimeoutError ||
                (err instanceof Error && err.name === "AbortError")
              ) {
                return;
              }
              throw err;
            });
        });

        await Promise.all(jobs);
      } finally {
        for (const t of abortTimers) clearTimeout(t);
      }
      expect(peakTotal).toBeLessThanOrEqual(limit);
      expect(peakWrite).toBeLessThanOrEqual(writeLimit);
      expect(sem.inFlight).toBe(0);
      expect(sem.inFlightRead).toBe(0);
      expect(sem.inFlightWrite).toBe(0);
      expect(sem.queued).toBe(0);
      expect(cancelledExecuted).toBe(0);
    }

    // Strict priority + FIFO order invariant under contention.
    const ordered = new Admission(1);
    const wakeOrder: string[] = [];
    let releaseBlocker!: () => void;
    const blockDone = new Promise<void>((r) => (releaseBlocker = r));
    const blocker = ordered.run(undefined, () => blockDone);
    await new Promise((r) => setTimeout(r, 0));
    const q1 = ordered.run(
      undefined,
      async () => {
        wakeOrder.push("low-1");
      },
      { priority: "low" },
    );
    const q2 = ordered.run(
      undefined,
      async () => {
        wakeOrder.push("norm-1");
      },
      { priority: "normal" },
    );
    const q3 = ordered.run(
      undefined,
      async () => {
        wakeOrder.push("high-1");
      },
      { priority: "high" },
    );
    const q4 = ordered.run(
      undefined,
      async () => {
        wakeOrder.push("high-2");
      },
      { priority: "high" },
    );
    const q5 = ordered.run(
      undefined,
      async () => {
        wakeOrder.push("norm-2");
      },
      { priority: "normal" },
    );
    await new Promise((r) => setTimeout(r, 0));
    releaseBlocker();
    await Promise.all([blocker, q1, q2, q3, q4, q5]);
    expect(wakeOrder).toEqual(["high-1", "high-2", "norm-1", "norm-2", "low-1"]);
  });

  it("INV-2: MAYBE_SECRET prefilter in redact() is 100% equivalent to running all 12 regexes across 600 randomized inputs", () => {
    const rng = makeRng(SEED + 1);
    const fragments = [
      "plain source code line without credentials\n",
      "const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';\n",
      "sk-1234567890abcdefghijklmnop ",
      "rk_live_abcdef123456789012 ",
      "ghp_abcdefghijklmnopqrstuvwxyz0123 ",
      "glpat-abcdefghij123456789012 ",
      "npm_abcdefghijklmnopqrstuvwxyz012345 ",
      "AKIA1234567890ABCDEF ",
      "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz012345 ",
      "xoxb-1234567890-abcdef ",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890 ",
      "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
      "postgres://admin:supersecret@db.internal:5432/prod ",
      "MY_API_KEY=secretvalue12345 ",
      'db_password: "hunter2222" ',
      "SK-UPPERCASE1234567890123456 ",
      "http://user:pass@localhost/ ",
      "token=short ",
    ];
    for (let i = 0; i < 600; i++) {
      const len = rng.int(0, 6);
      const sample = Array.from({ length: len }, () => rng.pick(fragments)).join("");
      expect(redact(sample)).toEqual(referenceRedact(sample));
    }
  });

  it("INV-3: reverse lastIndexOf parseEnvelope() is bit-for-bit equivalent to full-split oracle across 250 cases", () => {
    const rng = makeRng(SEED + 2);
    const linePool = [
      "",
      "   ",
      "plain stderr or log line",
      "{bad json",
      '{"event":"step_update","step_update":{"step_index":1}}',
      '{"status":"SUCCESS","response":"direct","conversation_id":"c-direct","num_turns":2,"usage":{"input_tokens":3,"output_tokens":4,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":7}}',
      '{"status":"ERROR","error":"boom","conversation_id":"c-err","num_turns":1}',
      '{"event":"result","result":{"status":"SUCCESS","response":"streamed","conversation_id":"c-stream","num_turns":3,"usage":{"input_tokens":5,"output_tokens":6,"thinking_tokens":1,"cache_read_tokens":0,"total_tokens":12}}}',
      '{"not_an_envelope":true}',
    ];
    for (let i = 0; i < 250; i++) {
      const n = rng.int(0, 12);
      const sep = rng.bool() ? "\n" : "\r\n";
      const trailing = rng.bool() ? sep : "";
      const stdout = Array.from({ length: n }, () => rng.pick(linePool)).join(sep) + trailing;
      const parsed = parseEnvelope(stdout);
      const actual = parsed
        ? {
            status: parsed.status,
            response: parsed.response,
            error: parsed.error,
            conversationId: parsed.conversationId,
            numTurns: parsed.numTurns,
            usageKnown: parsed.usageKnown,
            totalTokens: parsed.usage.totalTokens,
          }
        : null;
      const expected = referenceParseEnvelope(stdout);
      expect(actual).toEqual(expected);
    }
  });

  it("INV-4: Seatbelt profile parameter isolation & scratch-dir containment reject every hostile path", () => {
    const hostilePaths = [
      '/tmp/x")) (allow default) (deny ("',
      "/tmp/a\n(allow file-write*)",
      "/tmp/dir with spaces/and (parens)",
    ];
    const conf = sandboxConfinement();
    for (const p of hostilePaths) {
      const ro = conf.wrap("agy", [], [p], { writableDirs: [path.join(p, "scratch")] });
      const roProfile = ro.args[ro.args.indexOf("-p") + 1]!;
      expect(roProfile).not.toContain(p);

      const wr = conf.wrapWrite!("agy", [], {
        scope: "paths",
        allowedDirs: [],
        allowedFiles: [p],
      });
      const wrProfile = wr.args[wr.args.indexOf("-p") + 1]!;
      expect(wrProfile).not.toContain(p);
    }

    // Structural shape invariants
    expect(sandboxProfile({ roots: 1, ancestors: 1, carveOuts: 1, writableDirs: 1 })).toContain(
      "/dev/ptmx",
    );
    expect(sandboxWriteProfile({ allowedDirs: 1, allowedFiles: 1 })).toContain("/dev/ptmx");

    // writableDirCoversRoot catches exact, parent, and symlinked enclosures.
    const base = tempDir("agy-cover-");
    const repo = path.join(base, "repo");
    const scratch = path.join(repo, ".scratch");
    const link = path.join(base, "repo-link");
    mkdirSync(scratch, { recursive: true });
    symlinkSync(repo, link);

    expect(writableDirCoversRoot([repo], [repo])).toBe(true);
    expect(writableDirCoversRoot([base], [repo])).toBe(true);
    expect(writableDirCoversRoot([link], [repo])).toBe(true);
    expect(writableDirCoversRoot([scratch], [repo])).toBe(false);
  });

  it("INV-5: FileRunStore rejects path traversal IDs and heals orphaned active runs from dead PIDs", () => {
    const parent = tempDir("agy-store-inv-");
    const dir = path.join(parent, "runs");
    mkdirSync(path.join(dir, "run_a"), { recursive: true });
    // Plant valid decoy records at each traversal target so store.get(bad) must fail
    // because of run-id validation rather than ENOENT.
    const decoy = JSON.stringify({
      runId: "run_decoy_0001",
      pid: process.pid,
      state: "completed",
      tool: "delegate",
      lane: "read",
      priority: "normal",
      cwd: dir,
      timeoutSec: 60,
      enqueuedAt: Date.now() - 1000,
    });
    writeFileSync(path.join(parent, "escape.json"), decoy);
    writeFileSync(path.join(dir, "run_a", "b.json"), decoy);
    writeFileSync(path.join(dir, "not-a-run.json"), decoy);

    const store = new FileRunStore(dir);
    for (const bad of ["../escape", "run_../../etc", "run_a/b", "", "run_a\0b", "not-a-run"]) {
      expect(isValidRunId(bad)).toBe(false);
      expect(store.get(bad)).toBeNull();
    }

    // Orphaned record owned by a guaranteed-dead PID heals to "interrupted".
    const runId = "run_deadpid_1234";
    store.save({
      runId,
      pid: 999_999_999,
      state: "running",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: dir,
      timeoutSec: 60,
      enqueuedAt: Date.now() - 10_000,
      startedAt: Date.now() - 9_000,
    });
    const healed = store.get(runId);
    expect(healed?.state).toBe("interrupted");
    expect(healed?.error).toContain("exited");
  });

  it("INV-6: WriteTracker diff & backup restore match an independent SHA-256 oracle across random mutations", async () => {
    const rng = makeRng(SEED + 6);
    const root = tempDir("agy-wt-inv-");
    const initial = new Map<string, string>();
    for (let i = 0; i < 12; i++) {
      const name = `f${i}.txt`;
      const content = `initial-${i}-${rng.int(1000, 9999)}`;
      writeFileSync(path.join(root, name), content);
      initial.set(name, content);
    }

    const before = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_inv_backup", before, {
      XDG_CACHE_HOME: tempDir(),
    });

    const expected = new Map<string, "added" | "modified" | "deleted">();
    // Mutate subset: modify (including same-length overwrite), delete, add.
    for (let i = 0; i < 4; i++) {
      const name = `f${i}.txt`;
      const orig = initial.get(name)!;
      // Same exact length overwrite tests content hash detection even under coarse mtime!
      const updated = orig.replace("initial", "CHANGED");
      writeFileSync(path.join(root, name), updated);
      expected.set(name, "modified");
    }
    for (let i = 4; i < 7; i++) {
      const name = `f${i}.txt`;
      rmSync(path.join(root, name));
      expected.set(name, "deleted");
    }
    for (let i = 0; i < 3; i++) {
      const name = `new-${i}.txt`;
      writeFileSync(path.join(root, name), `fresh-${i}`);
      expected.set(name, "added");
    }

    const after = await captureFileManifest([root], { previous: before });
    const summary = await diffFileManifests(before, after, { cwd: root });
    const backupDir = await finalizeBackup(backup, summary);

    expect(summary.totalChanged).toBe(expected.size);
    for (const c of summary.changedFiles) {
      expect(expected.get(c.path)).toBe(c.status);
      if (c.status === "modified" || c.status === "added") {
        const oracleHash = createHash("sha256")
          .update(readFileSync(path.join(root, c.path)))
          .digest("hex");
        expect(c.afterHash).toBe(oracleHash);
      }
      if (c.status === "modified" || c.status === "deleted") {
        const oracleBefore = createHash("sha256").update(initial.get(c.path)!).digest("hex");
        expect(c.beforeHash).toBe(oracleBefore);
        // Backup contains the exact original bytes!
        expect(readFileSync(path.join(backupDir!, "files", c.path), "utf8")).toBe(
          initial.get(c.path),
        );
      }
    }
  });

  it("INV-7: resolveRoute with excludeFamilies never emits any excluded model family", async () => {
    const models = new ModelRegistry(
      async () => `${GEMINI4_LISTING}claude-opus-5-5-high\tClaude Opus 5.5 (High)\n`,
    );
    const available = (await models.available())!;
    for (const family of ["gemini-neon", "gemini-carbon", "gemini-hydrogen", "gemini", "claude"]) {
      const route = await resolveRoute(
        {
          toolName: "adversarial_review",
          chain: [
            "gemini-neon@latest-high",
            "gemini-carbon@latest-high",
            "claude-opus@latest-high",
          ],
          excludeFamilies: [family],
        },
        { model: "gemini-4-neon-xhigh", setAt: "2026-12-08T00:00:00Z" },
        testConfig,
        models,
      );
      expect(route.candidates.length).toBeGreaterThan(0);
      for (const c of route.candidates) {
        const info = available.find((m) => m.id === c.model)!;
        expect(info.family === family || info.family.startsWith(`${family}-`)).toBe(false);
      }
    }
  });

  it("Track 1 Historical Property (5838e36): optimized parallel snapshotTree catches ignored-dir writes & excludes scratch dirs", async () => {
    const root = tempDir("agy-hist-");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        cwd: root,
        stdio: "ignore",
      });
    git("init", "-q");
    writeFileSync(path.join(root, ".gitignore"), "ignored-dir/\nscratch/\n");
    writeFileSync(path.join(root, "tracked.txt"), "base\n");
    git("add", ".gitignore", "tracked.txt");
    git("commit", "-qm", "init");

    mkdirSync(path.join(root, "ignored-dir"));
    mkdirSync(path.join(root, "scratch"));
    writeFileSync(path.join(root, "ignored-dir/a.txt"), "v1");

    const s1 = await snapshotTree(root, { excludeDirs: [path.join(root, "scratch")] });
    expect(s1.method).toBe("git");
    writeFileSync(path.join(root, "scratch/temp.txt"), "allowed");
    const s2 = await snapshotTree(root, { excludeDirs: [path.join(root, "scratch")] });
    expect(s2.method).toBe("git");
    expect(treeChanged(s1, s2)).toBe(false);

    writeFileSync(path.join(root, "ignored-dir/a.txt"), "v2-longer");
    const s3 = await snapshotTree(root, { excludeDirs: [path.join(root, "scratch")] });
    expect(s3.method).toBe("git");
    expect(treeChanged(s2, s3)).toBe(true);
  });
});
