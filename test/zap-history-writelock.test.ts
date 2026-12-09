// G4 P1 (910f24e / B9): overlapping write roots never hold the write lock at the same time.
// Entry point Admission.run(_, fn, { writeLockKey }) exists at a8d5b67 (pre-fix) and dcb4915.
import { describe, expect, it } from "vitest";
import { Admission } from "../src/concurrency.js";
import { flush, makeRng, G4_SEED } from "./zap-history-rng.js";

// Independent oracle: segment-prefix relation on POSIX absolute paths.
const segs = (p: string) => p.split("/").filter(Boolean);
function overlap(a: string, b: string): boolean {
  const x = segs(a);
  const y = segs(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return false;
  return true;
}
const POOL = ["/w", "/w/a", "/w/a/b", "/w/a/b/c", "/w/ab", "/w/c", "/x", "/x/..foo", "/x/y"];

describe(`G4 P1 write-lock overlap (seed 0x${G4_SEED.toString(16)})`, () => {
  it("never runs two write jobs with overlapping roots concurrently, and drains every job", async () => {
    const rng = makeRng(G4_SEED + 1);
    for (let trial = 0; trial < 60; trial++) {
      const adm = new Admission(16);
      const n = rng.int(2, 7);
      const running = new Map<number, { root: string; release: () => void }>();
      const done: boolean[] = [];
      const jobs: Promise<unknown>[] = [];
      for (let i = 0; i < n; i++) {
        const root = rng.pick(POOL);
        done.push(false);
        jobs.push(
          adm
            .run(
              undefined,
              () =>
                new Promise<void>((resolve) => {
                  running.set(i, {
                    root,
                    release: () => {
                      running.delete(i);
                      resolve();
                    },
                  });
                }),
              { writeLockKey: root },
            )
            .then(() => {
              done[i] = true;
            }),
        );
      }
      for (let step = 0; step < 100 && done.some((d) => !d); step++) {
        await flush();
        const live = [...running.entries()];
        for (let a = 0; a < live.length; a++)
          for (let b = a + 1; b < live.length; b++)
            expect(
              overlap(live[a]![1].root, live[b]![1].root),
              `trial ${trial}: jobs ${live[a]![0]} (${live[a]![1].root}) and ${live[b]![0]} (${live[b]![1].root}) ran together`,
            ).toBe(false);
        if (live.length === 0) {
          expect(done.every(Boolean), `trial ${trial}: deadlock, nothing running`).toBe(true);
          break;
        }
        rng.pick(live)[1].release();
      }
      await Promise.all(jobs);
    }
  });
});
