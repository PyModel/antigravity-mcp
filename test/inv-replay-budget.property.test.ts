import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { AttemptBudget, ExecutionDeadline } from "../src/attempt-budget.js";
import {
  canSafelyRepeat,
  continuationOf,
  type DelegationRequest,
} from "../src/delegation-types.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { AgyFailure } from "../src/failure.js";
import { UpstreamBreaker, type UpstreamLease } from "../src/upstream-breaker.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 1_000);
const opts = { seed: 20261221, numRuns: RUNS };

describe("what may be repeated", () => {
  it("never repeats a write that may have run, nor anything next to a live or changed tree", () => {
    fc.assert(
      fc.property(
        fc.record(
          {
            numTurns: fc.constantFrom(0, 0, 1, 3),
            noExecution: fc.boolean(),
            partialOutput: fc.constantFrom("", "some text"),
            usageKnown: fc.boolean(),
            tokens: fc.constantFrom(0, 0, 12),
            treeKillUnconfirmed: fc.boolean(),
          },
          { requiredKeys: [] },
        ),
        fc.boolean(),
        fc.constantFrom(true, false, undefined),
        fc.boolean(),
        ({ tokens, ...meta }, readOnly, treeMoved, enforced) => {
          const err = Object.assign(new Error("x"), meta, {
            ...(tokens === undefined ? {} : { usage: { ...EMPTY_USAGE, totalTokens: tokens } }),
          });
          const allowed = canSafelyRepeat(err, readOnly, treeMoved, enforced);
          const provedIdle =
            meta.numTurns === 0 &&
            meta.noExecution !== false &&
            !meta.partialOutput &&
            meta.usageKnown !== false &&
            !tokens;
          if (treeMoved === true || meta.treeKillUnconfirmed) expect(allowed).toBe(false);
          else if (!readOnly) expect(allowed, "a write replay needs proof").toBe(provedIdle);
          else if (allowed && !provedIdle) {
            // A read-only repeat needs an unchanged tree or enforced confinement.
            expect(treeMoved === false || enforced).toBe(true);
            expect(meta.partialOutput ?? "").toBe("");
          }
        },
      ),
      opts,
    );
  });

  it("reports a session as resumed only when agy names the same one", () => {
    const id = fc.option(fc.constantFrom("conv-1", "conv-2", "CONV-1"), { nil: undefined });
    fc.assert(
      fc.property(id, id, (requested, reported) => {
        const resumed = continuationOf(requested, reported).continuation?.resumed;
        expect(resumed === true).toBe(requested !== undefined && requested === reported);
      }),
      opts,
    );
  });
});

describe("one deadline and one budget for all attempts", () => {
  it("never hands an attempt more time or tokens than the caller has left", () => {
    const attempt = fc.record({
      ms: fc.integer({ min: 0, max: 40_000 }),
      tokens: fc.integer({ min: 0, max: 400 }),
      cached: fc.integer({ min: 0, max: 400 }),
      known: fc.boolean(),
      backoff: fc.integer({ min: 0, max: 2_000 }),
    });
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 90 }),
        fc.option(fc.integer({ min: 1, max: 800 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 800 }), { nil: undefined }),
        fc.array(attempt, { minLength: 1, maxLength: 8 }),
        (timeoutSec, maxTokens, maxCacheReadTokens, attempts) => {
          let clock = 5_000;
          let starts = 0;
          const deadline = new ExecutionDeadline(
            timeoutSec,
            () => clock,
            () => starts++,
          );
          const request = {
            timeoutSec,
            ...(maxTokens === undefined ? {} : { maxTokens }),
            ...(maxCacheReadTokens === undefined ? {} : { maxCacheReadTokens }),
          } as DelegationRequest;
          const budget = new AttemptBudget(request, deadline);
          clock += 7_000; // Waiting in the queue is free.
          const cutoff = clock + timeoutSec * 1_000;
          let spent = 0;
          let cached = 0;
          let known = true;
          let failed = false;
          for (const a of attempts) {
            const outOfTokens =
              (maxTokens !== undefined && (!known || spent >= maxTokens)) ||
              (maxCacheReadTokens !== undefined && (!known || cached >= maxCacheReadTokens));
            const mustRefuse = clock >= cutoff || (failed && outOfTokens);
            let next: DelegationRequest | undefined;
            try {
              next = budget.nextRequest();
            } catch {
              // Refused.
            }
            expect(next === undefined).toBe(mustRefuse);
            if (!next) break;
            expect(clock + next.timeoutSec * 1_000).toBeLessThanOrEqual(cutoff + 0.001);
            if (maxTokens !== undefined) {
              expect(next.maxTokens).toBe(maxTokens - spent);
              expect(next.maxTokens).toBeGreaterThan(0);
            }
            if (maxCacheReadTokens !== undefined)
              expect(next.maxCacheReadTokens).toBe(maxCacheReadTokens - cached);
            clock += a.ms;
            spent += a.tokens;
            cached += a.cached;
            known &&= a.known;
            failed = true;
            budget.recordFailure(
              Object.assign(new Error("quota"), {
                usage: { ...EMPTY_USAGE, totalTokens: a.tokens, cacheReadTokens: a.cached },
                usageKnown: a.known,
                numTurns: 0,
              }),
            );
            if (budget.canRetry(a.backoff)) expect(clock + a.backoff).toBeLessThan(cutoff);
          }
          expect(starts, "the clock starts once").toBeLessThanOrEqual(1);
        },
      ),
      opts,
    );
  });
});

describe("the upstream breaker", () => {
  const op = fc.oneof(
    { weight: 4, arbitrary: fc.constant({ op: "admit" as const }) },
    { weight: 2, arbitrary: fc.nat(5).map((n) => ({ op: "release" as const, n })) },
    {
      weight: 3,
      arbitrary: fc
        .constantFrom("network" as const, "unauthenticated" as const)
        .map((kind) => ({ op: "fail" as const, kind })),
    },
    { weight: 1, arbitrary: fc.constant({ op: "healthy" as const }) },
    {
      weight: 3,
      arbitrary: fc.integer({ min: 1, max: 300 }).map((ms) => ({ op: "wait" as const, ms })),
    },
  );

  it("lets one probe at a time into an outage, bounds the hold, and reopens on recovery", async () => {
    const MAX_HOLD = 80;
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: 3, maxLength: 40 }), async (steps) => {
        let clock = 1_000;
        const breaker = new UpstreamBreaker(undefined, {
          maxWaitMs: 0,
          baseHoldMs: 10,
          maxHoldMs: MAX_HOLD,
          now: () => clock,
        });
        let probes: UpstreamLease[] = [];
        let tripped = false;
        for (const s of steps) {
          if (s.op === "wait") clock += s.ms;
          else if (s.op === "release") {
            const lease = probes[s.n % Math.max(1, probes.length)];
            lease?.release();
            lease?.release();
            probes = probes.filter((p) => p !== lease);
          } else if (s.op === "fail") {
            breaker.recordOutcome(new AgyFailure(s.kind, "down"));
            tripped = true;
            expect(breaker.holdUntil()).toBeLessThanOrEqual(clock + MAX_HOLD);
          } else if (s.op === "healthy") {
            breaker.recordHealthy();
            tripped = false;
            probes = [];
          } else {
            const held = breaker.holdUntil() > clock;
            const lease = await breaker.admit().catch((err: unknown) => {
              expect((err as { finishedReason?: string }).finishedReason).toBe("not_started");
              return undefined;
            });
            if (!tripped) expect(lease?.probe).toBe(false);
            else if (held || probes.length > 0) expect(lease, "ran into an outage").toBeUndefined();
            else {
              expect(lease?.probe, "a free probe slot must be usable").toBe(true);
              probes.push(lease!);
            }
          }
        }
      }),
      { ...opts, numRuns: Math.min(RUNS, 5_000) },
    );
  }, 30_000);
});
