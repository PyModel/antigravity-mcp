import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { Delegation } from "../src/delegation-types.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { RunManager } from "../src/run-manager.js";
import { MemoryRunStore } from "../src/run-store.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 300);

/**
 * One idempotency key inside one server, against a reference model of the
 * documented contract:
 *  - an active run or a finished answer is always reused;
 *  - a failed, timed-out or started-then-cancelled write is reused unless the
 *    caller passes `retry_failed`, which starts attempt n+1 and names attempt n;
 *  - a run cancelled before it started frees the key.
 * The dispatcher below is the check-then-start step of `Delegator.dispatch`.
 */

type Phase = "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled";
interface Attempt {
  id: string;
  phase: Phase;
  started: boolean;
  n: number;
  resolve: (d: Delegation) => void;
  reject: (e: Error) => void;
  start: () => void;
}

const done = (timedOut: boolean): Delegation => ({
  output: "ok",
  attempts: [],
  timedOut,
  deniedActions: [],
  usage: EMPTY_USAGE,
  usageKnown: true,
  numTurns: 1,
  redactions: 0,
  warm: false,
});
const flush = () => new Promise<void>((r) => setImmediate(r));

const event = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("send" as const),
      key: fc.constantFrom("k1", "k2"),
      retry: fc.boolean(),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constantFrom(
        "start" as const,
        "succeed" as const,
        "fail" as const,
        "timeout" as const,
      ),
      key: fc.constantFrom("k1", "k2"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant("cancel" as const), key: fc.constantFrom("k1", "k2") }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("restart" as const) }) },
);

describe("an idempotency key within one server", () => {
  it("never runs twice at once, never repeats finished work, and numbers retries", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(event, { minLength: 3, maxLength: 30 }), async (events) => {
        let clock = 1_000;
        const store = new MemoryRunStore();
        let manager = new RunManager(store, false, () => clock);
        const history: Record<string, Attempt[]> = { k1: [], k2: [] };

        const send = (key: string, retryFailed: boolean): string => {
          const args = {
            idempotencyKey: key,
            retryFailed,
            fingerprint: `${key}:v2:x`,
            lane: "write" as const,
          };
          const dup = manager.checkDuplicate(args);
          if (dup?.kind === "reuse-live") return dup.handle.runId;
          if (dup?.kind === "reuse-saved") return dup.record.runId;
          const mine: Attempt = {
            id: "",
            phase: "queued",
            started: false,
            n: dup?.kind === "next-attempt" ? dup.attempt : 1,
            resolve: () => {},
            reject: () => {},
            start: () => {},
          };
          const h = manager.start(
            {
              tool: "delegate",
              lane: "write",
              priority: "normal",
              cwd: "/w",
              timeoutSec: 60,
              idempotencyKey: key,
              fingerprint: args.fingerprint,
              ...(dup?.kind === "next-attempt"
                ? { attempt: dup.attempt, priorAttemptRunId: dup.priorRunId }
                : {}),
            },
            (ctx) =>
              new Promise<Delegation>((resolve, reject) => {
                mine.resolve = resolve;
                mine.reject = reject;
                mine.start = () => ctx.markRunning("m");
              }),
          );
          mine.id = h.runId;
          // A run cancelled before it started never counted as an attempt.
          const prior = history[key]!.filter((a) => a.phase !== "cancelled" || a.started).at(-1);
          if (dup?.kind === "next-attempt") {
            expect(dup.priorRunId).toBe(prior?.id);
            expect(dup.attempt).toBe((prior?.n ?? 0) + 1);
          }
          history[key]!.push(mine);
          return h.runId;
        };

        for (const e of events) {
          clock += 5;
          if (e.op === "restart") {
            // Settled records survive a restart; live ones settle first (shutdown).
            manager.shutdown();
            await flush();
            for (const list of Object.values(history))
              for (const a of list)
                if (a.phase === "queued" || a.phase === "running") a.phase = "cancelled";
            manager = new RunManager(store, false, () => clock);
            continue;
          }
          const list = history[e.key]!;
          const last = list.at(-1);
          if (e.op === "send") {
            const before = list.length;
            const id = send(e.key, e.retry);
            const launched = list.length > before;
            const active = last?.phase === "queued" || last?.phase === "running";
            const freed = last === undefined || (last.phase === "cancelled" && !last.started);
            const retryable = ["failed", "timed_out", "cancelled"].includes(last?.phase ?? "");
            if (freed) {
              // The key falls back to the newest reusable attempt, if there is one.
              const older = list
                .slice(0, before)
                .filter((a) => a.phase !== "cancelled" || a.started);
              if (older.length === 0) expect(launched).toBe(true);
            } else if (active || last.phase === "completed") {
              expect(launched, `relaunched a ${last.phase} run`).toBe(false);
              expect(id).toBe(last.id);
            } else if (retryable) {
              expect(launched).toBe(e.retry);
              if (!launched) expect(id).toBe(last.id);
            }
          } else if (last && (last.phase === "queued" || last.phase === "running")) {
            if (e.op === "start") {
              last.start();
              last.phase = "running";
              last.started = true;
            } else if (e.op === "cancel") {
              const c = manager.cancel({ runId: last.id });
              last.reject(new Error("agy run cancelled by client."));
              await c;
              last.phase = "cancelled";
            } else {
              last.start();
              last.started = true;
              if (e.op === "fail") last.reject(new Error("boom"));
              else last.resolve(done(e.op === "timeout"));
              last.phase =
                e.op === "fail" ? "failed" : e.op === "timeout" ? "timed_out" : "completed";
            }
            await flush();
          }
          for (const l of Object.values(history)) {
            const live = l.filter((a) => a.phase === "queued" || a.phase === "running");
            expect(live.length, "two live runs for one key").toBeLessThanOrEqual(1);
            expect(
              l.filter((a) => a.phase === "completed").length,
              "finished work ran again",
            ).toBeLessThanOrEqual(1);
          }
        }
        manager.shutdown();
      }),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});
