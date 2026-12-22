import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { Delegation } from "../src/delegation-types.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { RunManager } from "../src/run-manager.js";
import { isTerminalState, MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 400);

/**
 * A run reaches exactly one terminal state and never leaves it, whatever order the
 * runner's callbacks, its settlement, cancel, pause and shutdown arrive in. The
 * store below keeps every version that would have reached disk.
 */

type Ctx = Parameters<Parameters<RunManager["start"]>[1]>[0];

class HistoryStore extends MemoryRunStore {
  readonly versions: RunRecord[] = [];
  override save(record: RunRecord): boolean | void {
    this.versions.push(structuredClone(record));
    return super.save(record);
  }
}

const result = (timedOut: boolean): Delegation => ({
  output: "final",
  attempts: [],
  timedOut,
  deniedActions: [],
  usage: EMPTY_USAGE,
  usageKnown: true,
  numTurns: 1,
  redactions: 0,
  warm: false,
});

const op = fc.constantFrom(
  "markRunning",
  "session",
  "partial",
  "usage",
  "child",
  "deadline",
  "write",
  "steer",
  "fanout",
  "succeed",
  "timeout",
  "fail",
  "abortError",
  "cancel",
  "pause",
  "shutdown",
);
type Op = typeof op extends fc.Arbitrary<infer T> ? T : never;

const flush = () => new Promise<void>((r) => setImmediate(r));

describe("RunManager lifecycle", () => {
  it("settles once: no later event changes the state, the answer or the finish time", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 24 }), async (ops) => {
        let clock = 1_000;
        const store = new HistoryStore();
        const manager = new RunManager(store, false, () => clock);
        let ctx!: Ctx;
        let resolve!: (d: Delegation) => void;
        let reject!: (e: Error) => void;
        let abortedSeen = false;
        const handle = manager.start(
          { tool: "delegate", lane: "write", priority: "normal", cwd: "/w", timeoutSec: 60 },
          (c) => {
            ctx = c;
            c.signal.addEventListener("abort", () => (abortedSeen = true));
            return new Promise<Delegation>((res, rej) => {
              resolve = res;
              reject = rej;
            });
          },
        );
        const pending: Promise<unknown>[] = [];
        const apply: Record<Op, () => void> = {
          markRunning: () => ctx.markRunning("m-high", "high"),
          session: () => ctx.onSessionId(`conv-${clock}`),
          partial: () => ctx.onPartialText(`text at ${clock}`),
          usage: () => ctx.onLiveUsage({ ...EMPTY_USAGE, totalTokens: clock }, clock),
          child: () => ctx.onChildSpawn({ pid: 4242, pgid: 4242, logPath: "/tmp/x.log" }),
          deadline: () => ctx.onDeadline(clock + 60_000),
          write: () => ctx.onWriteSummary({ changedFiles: [], totalChanged: 0 }),
          steer: () => ctx.onSteering([{ at: clock, text: "s", status: "dropped" }]),
          fanout: () =>
            ctx.onFanout({
              total: 1,
              completed: 0,
              answered: 0,
              legs: [{ label: "a", state: "running" }],
            }),
          succeed: () => resolve(result(false)),
          timeout: () => resolve(result(true)),
          fail: () => reject(new Error("boom")),
          abortError: () => {
            // What the runner does once it sees the abort.
            if (abortedSeen) reject(new Error("agy run cancelled by client."));
          },
          cancel: () => {
            pending.push(manager.cancel({ runId: handle.runId }));
            if (abortedSeen) reject(new Error("agy run cancelled by client."));
          },
          pause: () => {
            pending.push(manager.cancel({ runId: handle.runId, pause: true }));
            if (abortedSeen) reject(new Error("agy run cancelled by client."));
          },
          shutdown: () => manager.shutdown(),
        };
        for (const o of ops) {
          clock += 7;
          apply[o]();
          await flush();
        }
        clock += 7;
        reject(new Error("late failure"));
        resolve(result(false));
        await handle.promise.catch(() => {});
        await Promise.all(pending);
        await flush();

        const first = store.versions.findIndex((v) => isTerminalState(v.state));
        expect(first, "the run must settle on disk").toBeGreaterThanOrEqual(0);
        const settled = store.versions[first]!;
        expect(settled.finishedAt).toBeTypeOf("number");
        for (const later of store.versions.slice(first)) {
          expect(later.state).toBe(settled.state);
          expect(later.finishedAt).toBe(settled.finishedAt);
          expect(later.output).toBe(settled.output);
          expect(later.sessionId).toBe(settled.sessionId);
          expect(later.model).toBe(settled.model);
          expect(later.partialOutput).toBe(settled.partialOutput);
        }
        // A queued run never settles as if it had run, and get() agrees with disk.
        expect(store.versions.slice(0, first).every((v) => !isTerminalState(v.state))).toBe(true);
        expect(manager.get(handle.runId)?.state).toBe(settled.state);
        expect(manager.active()).toEqual({ running: [], queued: [] });
        if (settled.state !== "cancelled" || settled.error !== "Cancelled on server shutdown.")
          expect(settled.childPid, "a settled run holds no reapable child").toBeUndefined();
      }),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});
