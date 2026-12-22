import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { Admission, AbortError, QueueFullError, type Lane } from "../src/concurrency.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 150);

/**
 * Admission against a reference model. The model watches only what a caller can
 * see: which jobs entered their body, which settled, and in what order. It never
 * reads the locks' own bookkeeping while the plan runs.
 */

const ROOTS = ["/r", "/r/a", "/r/a/deep", "/r/b", "/r/ab", "/s"] as const;

/** Independent of the source's path.relative test: compares whole path segments. */
function nested(a: string, b: string): boolean {
  const x = a.split("/");
  const y = b.split("/");
  return x.slice(0, y.length).join("/") === b || y.slice(0, x.length).join("/") === a;
}

interface JobSpec {
  lane: Lane;
  conversation: string | undefined;
  roots: string[];
}
interface Job extends JobSpec {
  phase: "waiting" | "running" | "settled";
  aborted: boolean;
  outcome?: "ok" | "aborted" | "full";
  controller: AbortController;
  finish: () => void;
}

const jobSpec: fc.Arbitrary<JobSpec> = fc.record({
  lane: fc.constantFrom<Lane>("read", "write"),
  conversation: fc.option(fc.constantFrom("c1", "c2"), { nil: undefined }),
  roots: fc.uniqueArray(fc.constantFrom(...ROOTS), { minLength: 1, maxLength: 2 }),
});
const step = fc.oneof(
  { weight: 5, arbitrary: jobSpec.map((spec) => ({ op: "submit" as const, spec })) },
  { weight: 3, arbitrary: fc.nat(40).map((n) => ({ op: "finish" as const, n })) },
  { weight: 2, arbitrary: fc.nat(40).map((n) => ({ op: "abort" as const, n })) },
  // Finish and abort in the same tick: the wake and the abort race.
  {
    weight: 1,
    arbitrary: fc.tuple(fc.nat(40), fc.nat(40)).map(([n, m]) => ({ op: "both" as const, n, m })),
  },
);

const flush = () => new Promise<void>((r) => setImmediate(r));

describe("Admission keeps its promises under any interleaving", () => {
  it("caps slots and the queue, excludes overlapping writers, and returns every slot", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 5 }),
        fc.array(step, { minLength: 5, maxLength: 45 }),
        async (limit, writeLimit, depth, plan) => {
          const adm = new Admission(limit, {
            maxWriteConcurrency: writeLimit,
            maxQueueDepth: depth,
          });
          const jobs: Job[] = [];
          const running = () => jobs.filter((j) => j.phase === "running");
          const waiting = () => jobs.filter((j) => j.phase === "waiting" && !j.aborted);

          const submit = (spec: JobSpec): Job => {
            const job: Job = {
              ...spec,
              phase: "waiting",
              aborted: false,
              controller: new AbortController(),
              finish: () => {},
            };
            const body = new Promise<void>((r) => (job.finish = r));
            jobs.push(job);
            void adm
              .run(
                spec.conversation,
                () => {
                  expect(job.phase, "a settled job must never start").toBe("waiting");
                  expect(job.aborted, "a job cancelled while queued must never start").toBe(false);
                  job.phase = "running";
                  return body;
                },
                {
                  lane: spec.lane,
                  signal: job.controller.signal,
                  ...(spec.lane === "write" ? { writeLockKeys: spec.roots } : {}),
                },
              )
              .then(
                () => (job.outcome = "ok"),
                (err: unknown) => {
                  if (err instanceof QueueFullError) job.outcome = "full";
                  else if (err instanceof AbortError) job.outcome = "aborted";
                  else throw err;
                },
              )
              .finally(() => (job.phase = "settled"));
            return job;
          };
          const check = () => {
            const run = running();
            expect(run.length).toBeLessThanOrEqual(limit);
            const writers = run.filter((j) => j.lane === "write");
            expect(writers.length).toBeLessThanOrEqual(Math.min(limit, writeLimit));
            for (let i = 0; i < run.length; i++)
              for (let k = i + 1; k < run.length; k++) {
                const [a, b] = [run[i]!, run[k]!];
                if (a.conversation) expect(a.conversation).not.toBe(b.conversation);
                if (a.lane === "write" && b.lane === "write")
                  expect(a.roots.some((x) => b.roots.some((y) => nested(x, y)))).toBe(false);
              }
            expect(waiting().length, "the queue cap is a hard cap").toBeLessThanOrEqual(depth);
          };
          const finish = (n: number) => {
            const run = running();
            if (run.length) run[n % run.length]!.finish();
          };
          const abort = (n: number) => {
            const wait = waiting();
            if (!wait.length) return;
            const job = wait[n % wait.length]!;
            job.aborted = true;
            job.controller.abort();
          };

          for (const s of plan) {
            if (s.op === "submit") {
              const before = waiting().length;
              const job = submit(s.spec);
              await flush();
              if (job.outcome === "full") expect(before).toBeGreaterThanOrEqual(depth);
            } else if (s.op === "finish") finish(s.n);
            else if (s.op === "abort") abort(s.n);
            else {
              abort(s.m);
              finish(s.n);
            }
            await flush();
            check();
          }
          // Drain: every admitted job gets its turn.
          for (let guard = 0; jobs.some((j) => j.phase !== "settled"); guard++) {
            expect(guard, "a queued job starved").toBeLessThan(jobs.length + 2);
            for (const j of running()) j.finish();
            await flush();
            check();
          }
          for (const j of jobs) if (j.aborted) expect(j.outcome).toBe("aborted");
          // Every slot and lock came back: a full batch starts without queueing.
          const batch = Array.from({ length: limit }, () =>
            submit({ lane: "read", conversation: undefined, roots: [] }),
          );
          await flush();
          expect(batch.every((j) => j.phase === "running")).toBe(true);
          for (const j of batch) j.finish();
          await flush();
          const last = submit({ lane: "write", conversation: "c1", roots: [...ROOTS] });
          await flush();
          expect(last.phase).toBe("running");
          last.finish();
          await flush();
          expect([adm.inFlight, adm.queued]).toEqual([0, 0]);
        },
      ),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});
