import type { PreAdmissionGates } from "./admission-gates.js";
import { ExecutionDeadline } from "./attempt-budget.js";
import type { Capabilities } from "./capabilities.js";
import { AbortError, type Admission } from "./concurrency.js";
import type { Config } from "./config.js";
import type { AttemptInput } from "./delegation-attempt.js";
import { wrapTrackedProgress } from "./delegation-fanout.js";
import {
  finalizeFailedDelegation,
  joinSteerTurns,
  seatbeltDenialCollector,
  writeDelegationOutputFile,
  type OutputFileMeta,
} from "./delegation-helpers.js";
import { startWriteTracking, type PreparedDispatch } from "./delegation-policy.js";
import type { Delegation, DelegationDeps, DelegationRequest } from "./delegation-types.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import { completedFromDelegation, completedFromError, type LiveRunTracker } from "./live-runs.js";
import type { Effort } from "./models.js";
import type { Route } from "./routing.js";
import type { RunManager } from "./run-manager.js";
import { applyBriefPrecedence } from "./runner-args.js";
import { makeDenialTag } from "./sandbox-denials.js";
import {
  computeSoftDeadlinePlan,
  extractInterruptedTurn,
  makeReadOnlyWrapUpTool,
  mergeSoftDeadlineWrapUp,
  MIN_WRAP_UP_BUDGET_SEC,
  SOFT_DEADLINE_WRAP_UP_PROMPT,
  STEER_INTERRUPT_REASON,
} from "./soft-deadline.js";
import {
  addUsage,
  continueWithSteers,
  foldQueuedSteersForStart,
  type SteerBox,
} from "./steering.js";
import type { UsageLedger } from "./usage.js";
import { treeChanged, type TreeSnapshot } from "./worktree.js";

export type ManagedRunContext = Parameters<Parameters<RunManager["start"]>[1]>[0];

export interface ManagedRunHost {
  readonly cfg: Config;
  readonly deps: DelegationDeps;
  readonly admission: Admission;
  readonly ledger: UsageLedger;
  readonly runs: RunManager;
  readonly liveRuns: LiveRunTracker;
  readonly steers: SteerBox;
  readonly preGates: PreAdmissionGates;
  caps(): Capabilities;
  attemptWithInventoryRefresh(
    req: DelegationRequest,
    input: Omit<AttemptInput, "req">,
  ): Promise<Delegation>;
}

export interface ManagedRunParams {
  req: DelegationRequest;
  prepared: PreparedDispatch;
  depsList: string[];
  route: Route;
  writeLockKeys: { keys?: string[]; error?: unknown };
  refuseOnWriteConflict: boolean;
  fingerprintTree: () => Promise<TreeSnapshot>;
  startedAt: number;
  initialModel: string | undefined;
  initialEffort: Effort | undefined;
}

/**
 * Executes a single managed delegation run inside `RunManager.start`: waits on
 * pre-admission gates and lane slots, tracks writes/Seatbelt denials/steers,
 * runs attempts and follow-up steer turns, and updates live run telemetry.
 */
export async function executeManagedRun(
  host: ManagedRunHost,
  params: ManagedRunParams,
  ctx: ManagedRunContext,
): Promise<Delegation> {
  const {
    req,
    prepared,
    depsList,
    route,
    writeLockKeys,
    refuseOnWriteConflict,
    fingerprintTree,
    startedAt,
    initialModel,
    initialEffort,
  } = params;
  const {
    plan,
    roots,
    briefPrecedence,
    prompt,
    loadedPrompt,
    outputTarget,
    outputScope,
    readOnly,
    writePlan,
    mode,
    lane,
    priority,
    maxTokens,
    maxCacheReadTokens,
    idleStallSec,
    queueWaitSec,
  } = prepared;
  const parent = req.fanoutParent;

  if (!parent) {
    host.liveRuns.start({
      runId: ctx.runId,
      tool: req.tool.name,
      ...(initialModel ? { model: initialModel } : {}),
      ...(initialEffort ? { effort: initialEffort } : {}),
      mode,
      ...(readOnly ? { readOnly } : {}),
      ...(req.conversationId ? { conversationId: req.conversationId } : {}),
      ...(req.title ? { title: req.title } : {}),
      clientRef: req.clientRef,
    });
  }
  const liveRunId = parent ? parent.runId : ctx.runId;
  const trackedProgress = wrapTrackedProgress(req, host.liveRuns, liveRunId);
  let capturedSessionId: string | undefined = req.conversationId;
  const onSessionId = (id: string) => {
    capturedSessionId = id;
    ctx.onSessionId(id);
    if (!parent) host.liveRuns.update(ctx.runId, { conversationId: id });
  };
  // Opened before the first await, so before anyone can learn the run id.
  host.steers.open(ctx.runId);
  try {
    if (writeLockKeys.error !== undefined) throw writeLockKeys.error;
    const needsPreGate = host.preGates.needsGateWait(depsList, host.runs, host.cfg.maxHostLoad);
    let remainingQueueWaitMs = queueWaitSec === undefined ? undefined : queueWaitSec * 1000;
    if (needsPreGate) {
      remainingQueueWaitMs = await host.preGates.awaitGates({
        runId: ctx.runId,
        deps: depsList,
        runs: host.runs,
        maxHostLoad: host.cfg.maxHostLoad,
        signal: ctx.signal,
        queueWaitSec,
        admissionLoad: () => ({
          inFlight: host.admission.inFlight,
          queued: host.admission.queued,
        }),
      });
    }
    const finished = await host.admission.run(
      req.conversationId,
      async () => {
        // A fan-out leg is dispatched detached: its parent's cancel reaches the
        // child's controller only after dispatch returns. Check it here too.
        if (parent && req.signal?.aborted) throw new AbortError();
        host.ledger.assertWithinBudget();
        ctx.markRunning(initialModel);
        const turnStartedAt = host.deps.now?.() ?? Date.now();
        if (parent) {
          host.liveRuns.updateFanoutLeg(parent.runId, parent.legIndex, { state: "running" });
        } else {
          host.liveRuns.update(ctx.runId, { state: "running", stepType: "starting" });
        }
        const beforeSnap = plan ? await fingerprintTree() : { method: "none" as const };
        const collectWriteSummary = plan
          ? undefined
          : await startWriteTracking({
              runId: ctx.runId,
              roots,
              cwd: req.cwd,
              writePaths: req.writePaths,
              writableDirs: req.writableDirs,
              backup: req.backup ?? host.cfg.writeBackup,
              scopeLabel: writePlan.label,
              allowedPaths: writePlan.allowedPaths,
              scopeOnly: writePlan.spec?.scope === "paths",
              onSummary: (summary) => ctx.onWriteSummary(summary),
            });
        const acceptedTurns: string[] = [];
        let pendingScrubbed = "";
        let lastStreamedText = "";
        let priorUsage: AgyUsage = EMPTY_USAGE;
        let priorSteps = 0;
        let lastTurnSteps = 0;
        const onScrubbedOutput = outputTarget
          ? (text: string) => {
              pendingScrubbed = text;
            }
          : undefined;
        const denialTag =
          writePlan.spec || readOnly?.enforced ? makeDenialTag(ctx.runId) : undefined;
        const writeConfinementSpec =
          writePlan.spec && denialTag ? { ...writePlan.spec, denialTag } : writePlan.spec;
        const seatbelt = seatbeltDenialCollector(
          host.deps,
          denialTag,
          turnStartedAt,
          req.timeoutSec * 1000 + 60_000,
        );
        const collectSeatbeltDenials = seatbelt.collect;
        const managedReq: DelegationRequest = {
          ...req,
          signal: ctx.signal,
          maxTokens,
          ...(maxCacheReadTokens !== undefined ? { maxCacheReadTokens } : {}),
          ...(idleStallSec !== undefined ? { idleTimeoutSec: idleStallSec } : {}),
          ...(denialTag ? { denialTag } : {}),
          onProgress: (p) => {
            if (outputTarget && p.text) lastStreamedText = p.text;
            const turnSteps = p.modelSteps ?? 0;
            if (turnSteps > lastTurnSteps) lastTurnSteps = turnSteps;
            const totalSteps = priorSteps + lastTurnSteps;
            const hasPriorUsage = priorUsage.totalTokens > 0 || priorUsage.cacheReadTokens > 0;
            const combinedUsage = p.usage
              ? addUsage(priorUsage, p.usage)
              : hasPriorUsage
                ? priorUsage
                : undefined;
            if (combinedUsage !== undefined || totalSteps > 0) {
              ctx.onLiveUsage(combinedUsage, totalSteps);
            }
            ctx.onPartialText(p.text);
            trackedProgress({
              ...p,
              tokens: combinedUsage?.totalTokens ?? p.tokens,
              ...(combinedUsage ? { usage: combinedUsage } : {}),
              modelSteps: totalSteps,
            });
          },
        };
        const folded = foldQueuedSteersForStart({
          runId: ctx.runId,
          box: host.steers,
          prompt,
          allowLeadingDash: host.caps().has("--print"),
          ...(briefPrecedence ? { transformReplacement: applyBriefPrecedence } : {}),
          onSteering: (log) => ctx.onSteering(log),
        });
        const deadline = new ExecutionDeadline(
          req.timeoutSec,
          host.deps.now ?? Date.now,
          ctx.onDeadline,
        );
        const softPlan = computeSoftDeadlinePlan(
          req.timeoutSec,
          req.wrapUpSec ?? host.cfg.wrapUpSec,
        );
        const turn1Deadline = softPlan.enabled
          ? new ExecutionDeadline(softPlan.workSec, host.deps.now ?? Date.now, () => {
              deadline.begin();
            })
          : deadline;
        const bindTurnSignal = () => {
          const turnController = new AbortController();
          const onOuterAbort = () => turnController.abort(ctx.signal.reason);
          if (ctx.signal.aborted) turnController.abort(ctx.signal.reason);
          else ctx.signal.addEventListener("abort", onOuterAbort, { once: true });
          host.steers.setInterruptHook(ctx.runId, () => {
            if (turnController.signal.aborted) return false;
            turnController.abort(STEER_INTERRUPT_REASON);
            return true;
          });
          return {
            signal: turnController.signal,
            wasSteerInterrupted: () =>
              turnController.signal.aborted &&
              turnController.signal.reason === STEER_INTERRUPT_REASON &&
              !ctx.signal.aborted,
            cleanup: () => {
              host.steers.setInterruptHook(ctx.runId, undefined);
              ctx.signal.removeEventListener("abort", onOuterAbort);
            },
          };
        };
        const networkRetry = { used: false };
        let childSpawned = false;
        const onTurnSpawn = (info: { pid: number; pgid?: number; logPath: string }) => {
          seatbelt.start();
          childSpawned = true;
          ctx.onChildSpawn(info);
        };
        const writeOutputFile = (text: string, endedEarly?: string): OutputFileMeta =>
          writeDelegationOutputFile(outputTarget, outputScope, host.cfg.redact, text, endedEarly);
        const joinTurns = joinSteerTurns;
        let result: Delegation;
        let turn1Completed = false;
        try {
          const turn1 = bindTurnSignal();
          try {
            result = await host.attemptWithInventoryRefresh(
              {
                ...managedReq,
                timeoutSec: softPlan.enabled ? softPlan.workSec : req.timeoutSec,
                signal: turn1.signal,
              },
              {
                prompt: folded.prompt,
                deadline: turn1Deadline,
                networkRetry,
                onModelChange: ctx.markRunning,
                route,
                runId: ctx.runId,
                onSessionId,
                readOnlyPlan: plan,
                readOnlyEnforced: Boolean(readOnly?.enforced),
                before: beforeSnap,
                fingerprint: fingerprintTree,
                writeConfinement: writeConfinementSpec,
                onChildSpawn: onTurnSpawn,
                onScrubbedOutput,
              },
            );
          } catch (err) {
            if (!turn1.wasSteerInterrupted()) throw err;
            const extracted = extractInterruptedTurn(err, {
              sessionId: capturedSessionId,
              model: initialModel,
              effort: initialEffort,
              partialText: lastStreamedText,
            });
            if (!extracted.ok) {
              if (!extracted.unconfirmed) {
                host.steers.seal(ctx.runId, extracted.reason);
              }
              throw err;
            }
            result = extracted.delegation;
          } finally {
            turn1.cleanup();
          }
          turn1Completed = true;
          if (result.timedOut) folded.rollback("the first turn timed out", true);
          else folded.commit();
          if (outputTarget) {
            acceptedTurns.push(
              pendingScrubbed ||
                (result.timedOut && lastStreamedText ? lastStreamedText : result.output),
            );
            pendingScrubbed = "";
            lastStreamedText = "";
          }
          // Soft-deadline Phase 2 (`AG-11` / E3 / OP10): when the work phase timed out
          // with a live session and reserved wrap-up time remains, run a strictly
          // read-only (`plan`) summary turn before settling the run as timed out.
          if (
            softPlan.enabled &&
            result.timedOut &&
            !ctx.signal.aborted &&
            result.sessionId &&
            deadline.remainingMs() / 1000 >= MIN_WRAP_UP_BUDGET_SEC &&
            (maxTokens === undefined ||
              (result.usageKnown !== false && result.usage.totalTokens < maxTokens)) &&
            (maxCacheReadTokens === undefined ||
              (result.usageKnown !== false && result.usage.cacheReadTokens < maxCacheReadTokens))
          ) {
            const { model: _m, effort: _e, ...wrapBase } = managedReq;
            const wrapTool = makeReadOnlyWrapUpTool(req.tool);
            const wrapBudgetSec = Math.floor(deadline.remainingMs() / 1000);
            const wrapEnforced = Boolean(
              host.deps.confinement?.available && host.cfg.readOnlyEnforcement !== "off",
            );
            priorUsage = result.usage;
            priorSteps += lastTurnSteps;
            lastTurnSteps = 0;
            pendingScrubbed = "";
            lastStreamedText = "";
            try {
              const wrap = await host.attemptWithInventoryRefresh(
                {
                  ...wrapBase,
                  tool: wrapTool,
                  write: false,
                  conversationId: result.sessionId,
                  timeoutSec: wrapBudgetSec,
                  ...(maxTokens !== undefined
                    ? { maxTokens: maxTokens - result.usage.totalTokens }
                    : {}),
                  ...(maxCacheReadTokens !== undefined
                    ? { maxCacheReadTokens: maxCacheReadTokens - result.usage.cacheReadTokens }
                    : {}),
                },
                {
                  prompt: SOFT_DEADLINE_WRAP_UP_PROMPT,
                  deadline,
                  networkRetry,
                  route: { candidates: [{}] },
                  runId: ctx.runId,
                  onSessionId: (id) => {
                    if (id === result.sessionId) onSessionId(id);
                  },
                  readOnlyPlan: true,
                  readOnlyEnforced: wrapEnforced,
                  before: beforeSnap,
                  fingerprint: fingerprintTree,
                  writeConfinement: undefined,
                  onChildSpawn: ctx.onChildSpawn,
                  onScrubbedOutput,
                },
              );
              if (wrap.sessionId === result.sessionId) {
                result = mergeSoftDeadlineWrapUp(result, wrap, host.cfg.maxOutputChars);
                if (outputTarget) {
                  acceptedTurns.push(
                    pendingScrubbed ||
                      (wrap.timedOut && lastStreamedText ? lastStreamedText : wrap.output),
                  );
                  pendingScrubbed = "";
                  lastStreamedText = "";
                }
              } else {
                result = {
                  ...result,
                  note: [
                    result.note,
                    "Soft-deadline wrap-up skipped: agy answered from a different session.",
                  ]
                    .filter(Boolean)
                    .join(" "),
                };
              }
            } catch (wrapErr) {
              if (ctx.signal.aborted) throw wrapErr;
              const msg = wrapErr instanceof Error ? wrapErr.message : String(wrapErr);
              result = {
                ...result,
                note: [result.note, `Soft-deadline wrap-up failed: ${msg.slice(0, 160)}.`]
                  .filter(Boolean)
                  .join(" "),
              };
            }
          }
          // Steers sent while the turn ran: further turns of the same conversation,
          // still under this slot, lock and tracking. Like follow_up, a steer turn
          // names no model: the conversation keeps its own.
          const { model: _model, effort: _effort, ...steerBase } = managedReq;
          result = await continueWithSteers({
            runId: ctx.runId,
            box: host.steers,
            first: result,
            signal: ctx.signal,
            ...(maxTokens !== undefined ? { maxTokens } : {}),
            ...(maxCacheReadTokens !== undefined ? { maxCacheReadTokens } : {}),
            maxOutputChars: host.cfg.maxOutputChars,
            secondsLeft: () => deadline.remainingMs() / 1000,
            onSteering: (log) => ctx.onSteering(log),
            onTurnMerged: outputTarget
              ? (_turn, next) => {
                  acceptedTurns.push(
                    pendingScrubbed ||
                      (next.timedOut && lastStreamedText ? lastStreamedText : next.output),
                  );
                  pendingScrubbed = "";
                  lastStreamedText = "";
                }
              : undefined,
            runTurn: async (steerText, sessionId, budget) => {
              pendingScrubbed = "";
              lastStreamedText = "";
              priorUsage = budget.spent;
              priorSteps += lastTurnSteps;
              lastTurnSteps = 0;
              const turnN = bindTurnSignal();
              try {
                return await host.attemptWithInventoryRefresh(
                  {
                    ...steerBase,
                    conversationId: sessionId,
                    timeoutSec: budget.timeoutSec,
                    signal: turnN.signal,
                    ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
                    ...(budget.maxCacheReadTokens !== undefined
                      ? { maxCacheReadTokens: budget.maxCacheReadTokens }
                      : {}),
                  },
                  {
                    prompt: steerText,
                    deadline,
                    networkRetry,
                    route: { candidates: [{}] },
                    runId: ctx.runId,
                    // Only the run's own conversation may name the run's session.
                    onSessionId: (id) => {
                      if (id === sessionId) onSessionId(id);
                    },
                    readOnlyPlan: plan,
                    readOnlyEnforced: Boolean(readOnly?.enforced),
                    before: beforeSnap,
                    fingerprint: fingerprintTree,
                    writeConfinement: writeConfinementSpec,
                    onChildSpawn: ctx.onChildSpawn,
                    onScrubbedOutput,
                  },
                );
              } catch (turnErr) {
                if (!turnN.wasSteerInterrupted()) throw turnErr;
                const extracted = extractInterruptedTurn(turnErr, {
                  sessionId,
                  partialText: lastStreamedText,
                });
                if (!extracted.ok) throw turnErr;
                return extracted.delegation;
              } finally {
                turnN.cleanup();
              }
            },
          });
        } catch (err) {
          await finalizeFailedDelegation({
            err,
            turn1Completed,
            childSpawned,
            aborted: ctx.signal.aborted,
            plan,
            readOnly,
            beforeSnap,
            fingerprint: fingerprintTree,
            rollbackSteers: folded.rollback,
            collectSeatbeltDenials,
            releaseSeatbeltStream: seatbelt.release,
            collectWriteSummary,
            outputTarget,
            writeOutputFile,
            acceptedTurns,
            pendingScrubbed,
            lastStreamedText,
          });
          throw err;
        }
        const durationMs = Math.max(0, (host.deps.now?.() ?? Date.now()) - turnStartedAt);
        const [wrote, writeSummary, seatbeltDenials] = await Promise.all([
          plan ? fingerprintTree().then((after) => treeChanged(beforeSnap, after)) : undefined,
          plan ? undefined : collectWriteSummary?.(),
          collectSeatbeltDenials(),
        ]);
        if (writeSummary && seatbeltDenials?.length) {
          writeSummary.seatbeltDenials = seatbeltDenials;
        }
        let outputFileMeta: OutputFileMeta = {};
        if (outputTarget && outputScope) {
          const fullOutput =
            acceptedTurns.length > 1
              ? joinTurns(acceptedTurns)
              : (acceptedTurns[0] ?? result.output);
          outputFileMeta = writeOutputFile(
            fullOutput,
            result.timedOut ? (result.finishedReason ?? "timed out") : undefined,
          );
        }
        return {
          ...result,
          runId: ctx.runId,
          durationMs,
          ...(loadedPrompt
            ? { promptFile: loadedPrompt.path, promptSha256: loadedPrompt.sha256 }
            : {}),
          ...outputFileMeta,
          ...(plan && readOnly ? { readOnly } : {}),
          ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
          ...(writeSummary ? { writeSummary } : {}),
          ...(seatbeltDenials?.length ? { seatbeltDenials } : {}),
          ...(briefPrecedence ? { briefPrecedence: true } : {}),
          ...(plan && wrote !== undefined ? { wroteInReadOnlyMode: wrote } : {}),
        };
      },
      {
        lane,
        priority,
        signal: ctx.signal,
        id: ctx.runId,
        ...(writeLockKeys.keys?.length ? { writeLockKeys: writeLockKeys.keys } : {}),
        ...(refuseOnWriteConflict ? { refuseOnWriteConflict: true } : {}),
        ...(remainingQueueWaitMs !== undefined ? { queueWaitTimeoutMs: remainingQueueWaitMs } : {}),
      },
    );
    host.steers.close(ctx.runId, "the run finished");
    if (!parent) {
      host.liveRuns.finish(ctx.runId, {
        ...completedFromDelegation(req.tool.name, mode, finished),
        lastStep: host.runs.get(ctx.runId)?.lastStep,
        startedAt,
      });
    }
    return finished;
  } catch (err) {
    const dropped = host.steers.close(
      ctx.runId,
      ctx.signal.aborted ? "the run was cancelled" : "the run failed before its turn ended",
    );
    if (dropped) {
      ctx.onSteering(dropped);
      if (err instanceof Error) Object.assign(err, { steering: dropped });
    }
    if (!parent) {
      host.liveRuns.finish(ctx.runId, {
        ...completedFromError(req.tool.name, mode, err, {
          model: initialModel,
          effort: initialEffort,
          readOnly,
        }),
        lastStep: host.runs.get(ctx.runId)?.lastStep,
        startedAt,
      });
    }
    throw err;
  }
}
