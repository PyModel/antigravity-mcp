import { describe, expect, it } from "vitest";
import { Admission, KeyedMutex } from "../src/concurrency.js";

const tick = () => new Promise((r) => setImmediate(r));

describe("Z4 pins for the concurrency dedupe slice", () => {
  it("KeyedMutex compares keys by equality, not path containment", async () => {
    const mutex = new KeyedMutex();
    let release!: () => void;
    const held = mutex.run("conv/a", () => new Promise<void>((r) => (release = r)));
    let childRan = false;
    const child = mutex.run("conv/a/b", async () => {
      childRan = true;
    });
    await tick();
    expect(childRan).toBe(true);
    expect(mutex.queued).toBe(0);
    release();
    await Promise.all([held, child]);
  });

  it("an aborted overlap waiter unblocks the disjoint waiter queued behind it", async () => {
    const admission = new Admission(8);
    let releaseA!: () => void;
    const a = admission.run(undefined, () => new Promise<void>((r) => (releaseA = r)), {
      writeLockKeys: ["/w/a"],
    });
    const ctl = new AbortController();
    const blocker = admission
      .run(undefined, async () => {}, { writeLockKeys: ["/w/a", "/w/b"], signal: ctl.signal })
      .catch((e: Error) => e.name);
    let bRan = false;
    const b = admission.run(
      undefined,
      async () => {
        bRan = true;
      },
      { writeLockKeys: ["/w/b"] },
    );
    await tick();
    expect(bRan).toBe(false);
    ctl.abort();
    await tick();
    await tick();
    expect(bRan).toBe(true);
    releaseA();
    await Promise.all([a, b]);
    expect(await blocker).toBe("AbortError");
  });
});
