// G4 P2 (910f24e / B1): KeyedMutex.run never settles before the fn it started settles,
// surfaces fn's own outcome once fn started, and keeps per-key mutual exclusion,
// under random abort points. KeyedMutex.run(key, fn, signal) exists at a8d5b67 and dcb4915.
import { describe, expect, it } from "vitest";
import { KeyedMutex } from "../src/concurrency.js";
import { flush, makeRng, G4_SEED } from "./zap-history-rng.js";

describe(`G4 P2 KeyedMutex abort ordering (seed 0x${G4_SEED.toString(16)})`, () => {
  it("run() settles only after its started fn settles, with fn's own error", async () => {
    const rng = makeRng(G4_SEED + 2);
    for (let trial = 0; trial < 80; trial++) {
      const m = new KeyedMutex();
      const keys = ["k1", "k2"];
      const n = rng.int(1, 5);
      const holders = new Map<string, number>();
      type Job = {
        key: string;
        ac: AbortController;
        started: boolean;
        fnSettled: boolean;
        runSettled: boolean;
        finish?: (ok: boolean) => void;
        outcome?: unknown;
      };
      const jobs: Job[] = [];
      const runs: Promise<void>[] = [];
      for (let i = 0; i < n; i++) {
        const job: Job = {
          key: rng.pick(keys),
          ac: new AbortController(),
          started: false,
          fnSettled: false,
          runSettled: false,
        };
        jobs.push(job);
        runs.push(
          m
            .run(
              job.key,
              () => {
                expect(holders.get(job.key) ?? 0, `trial ${trial}: two holders of ${job.key}`).toBe(
                  0,
                );
                holders.set(job.key, 1);
                job.started = true;
                return new Promise<string>((resolve, reject) => {
                  job.finish = (ok) => {
                    holders.set(job.key, 0);
                    job.fnSettled = true;
                    if (ok) resolve(`ok${i}`);
                    else reject(new Error(`fn${i}-failed`));
                  };
                });
              },
              job.ac.signal,
            )
            .then(
              (v) => {
                job.outcome = v;
              },
              (e) => {
                job.outcome = e;
              },
            )
            .finally(() => {
              job.runSettled = true;
              if (job.started) {
                expect(
                  job.fnSettled,
                  `trial ${trial}: run() for job ${i} settled before its fn settled`,
                ).toBe(true);
              }
            }),
        );
      }
      for (let step = 0; step < 60; step++) {
        await flush();
        const live = jobs.filter((j) => j.started && !j.fnSettled);
        const pending = jobs.filter((j) => !j.runSettled);
        if (pending.length === 0) break;
        if (rng.int(0, 2) === 0) rng.pick(pending).ac.abort();
        if (live.length) rng.pick(live).finish!(rng.bool());
        else if (!jobs.some((j) => !j.started && !j.runSettled)) break;
      }
      for (const j of jobs) if (j.started && !j.fnSettled) j.finish!(true);
      await Promise.all(runs);
      for (const [i, j] of jobs.entries()) {
        if (j.started && j.outcome instanceof Error) {
          expect(
            j.outcome.message,
            `trial ${trial}: job ${i} started fn but got ${j.outcome.name}`,
          ).toMatch(/^fn\d+-failed$/);
        }
      }
    }
  });
});
