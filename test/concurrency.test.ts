import { describe, it, expect } from "vitest";
import {
  AbortError,
  Admission,
  KeyedMutex,
  QueueFullError,
  QueueWaitTimeoutError,
  Semaphore,
} from "../src/concurrency.js";

/** A job that reports when it starts and finishes, and finishes on demand. */
function job(log: string[], name: string) {
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  return {
    finish,
    run: async () => {
      log.push(`start ${name}`);
      await done;
      log.push(`end ${name}`);
      return name;
    },
  };
}

describe("Semaphore", () => {
  it("never lets more than `limit` holders run at once", async () => {
    const sem = new Semaphore(2);
    const log: string[] = [];
    const jobs = ["a", "b", "c"].map((n) => job(log, n));
    const running = jobs.map((j) => sem.run(j.run));

    await Promise.resolve();
    expect(log).toEqual(["start a", "start b"]);
    expect(sem.inFlight).toBe(2);
    expect(sem.queued).toBe(1);

    jobs[0]!.finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toEqual(["start a", "start b", "end a", "start c"]);

    jobs[1]!.finish();
    jobs[2]!.finish();
    expect(await Promise.all(running)).toEqual(["a", "b", "c"]);
    expect(sem.inFlight).toBe(0);
  });

  it("never overlaps holders, whichever microtask a new caller arrives on", async () => {
    // The handover from a releasing holder to a woken waiter spans several
    // microtasks. A caller arriving inside that window must not be able to take
    // the slot the waiter was already woken for, so the arrivals below are
    // deliberately spread across different points in it.
    const sem = new Semaphore(1);
    let live = 0;
    let peak = 0;
    let completed = 0;
    const gates: (() => void)[] = [];
    const hold = () =>
      sem.run(async () => {
        live++;
        peak = Math.max(peak, live);
        await new Promise<void>((resolve) => gates.push(resolve));
        live--;
        completed++;
      });

    // Bounded: a dropped handoff must fail this test, not spin the microtask
    // queue so Vitest's own timeout never runs (PR #102 review).
    const waitForGate = async () => {
      for (let i = 0; i < 10_000 && gates.length === 0; i++) await Promise.resolve();
      if (gates.length === 0) throw new Error("no gate arrived within 10000 microtasks");
    };

    const running = [hold(), hold()];
    for (let hops = 0; hops < 4; hops++) {
      await waitForGate();
      const release = gates.shift();
      expect(release).toBeDefined();
      release!();
      for (let i = 0; i < hops; i++) await Promise.resolve();
      running.push(hold());
    }
    while (completed < running.length) {
      if (gates.length > 0) gates.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(running);
    expect(peak).toBe(1);
    expect(sem.inFlight).toBe(0);
  });

  it("releases the slot when the job throws", async () => {
    const sem = new Semaphore(1);
    await expect(sem.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(sem.inFlight).toBe(0);
    await expect(sem.run(() => Promise.resolve("after"))).resolves.toBe("after");
  });
});

describe("KeyedMutex", () => {
  it("serialises jobs on the same key and overlaps different keys", async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const a1 = job(log, "a1");
    const a2 = job(log, "a2");
    const b1 = job(log, "b1");

    const running = [mutex.run("a", a1.run), mutex.run("a", a2.run), mutex.run("b", b1.run)];

    await new Promise((r) => setTimeout(r, 0));
    expect(log.sort()).toEqual(["start a1", "start b1"]);

    a1.finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toContain("start a2");

    a2.finish();
    b1.finish();
    await Promise.all(running);
  });

  it("a failed job does not poison the next one on the same key", async () => {
    const mutex = new KeyedMutex();
    await expect(mutex.run("k", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(mutex.run("k", () => Promise.resolve("ok"))).resolves.toBe("ok");
  });
});

describe("Admission", () => {
  it("applies the global cap and the per-conversation lock together", async () => {
    const admission = new Admission(2);
    const log: string[] = [];
    const jobs = ["x", "y", "z"].map((n) => job(log, n));
    const running = [
      admission.run("conv", jobs[0]!.run),
      admission.run("conv", jobs[1]!.run),
      admission.run(undefined, jobs[2]!.run),
    ];

    await new Promise((r) => setTimeout(r, 0));
    // Two slots, but the first two share a conversation, so only one of them runs.
    expect([...log].sort()).toEqual(["start x", "start z"]);

    jobs[0]!.finish();
    jobs[2]!.finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toContain("start y");
    jobs[1]!.finish();
    await Promise.all(running);
    expect(admission.inFlight).toBe(0);
  });
});

describe("PR #102 review: admission handoff", () => {
  it("m9: a write lock granted after the queue deadline does not start the run", async () => {
    const admission = new Admission(2);
    let releaseA!: () => void;
    const a = admission.run(undefined, () => new Promise<void>((r) => (releaseA = r)), {
      writeLockKeys: ["/repo/a"],
    });
    let bStarted = false;
    const b = admission.run(
      undefined,
      async () => {
        bStarted = true;
      },
      { writeLockKeys: ["/repo/a"], queueWaitTimeoutMs: 30 },
    );
    const outcome = b.then(
      () => "started",
      (e: unknown) => e,
    );
    // Hold the event loop past B's deadline, then release A in the same tick, so
    // the lock is handed to B before B's own timeout callback can run.
    await new Promise<void>((r) =>
      setTimeout(() => {
        const until = Date.now() + 50;
        while (Date.now() < until) {
          // spin past the deadline
        }
        releaseA();
        r();
      }, 5),
    );
    await a;
    expect(await outcome).toBeInstanceOf(QueueWaitTimeoutError);
    expect(bStarted).toBe(false);
    expect(admission.inFlight).toBe(0);
  });

  it("m9: an uncontended run with a queue deadline still starts at once", async () => {
    const admission = new Admission(1);
    await expect(
      admission.run(undefined, async () => "ok", { queueWaitTimeoutMs: 1 }),
    ).resolves.toBe("ok");
  });

  it("m10: a run granted its lock keeps its queue reservation through the handoff", async () => {
    const admission = new Admission(1, { maxQueueDepth: 2 });
    let releaseX!: () => void;
    const x = admission.run(undefined, () => new Promise<void>((r) => (releaseX = r)), {
      writeLockKeys: ["/repo/a"],
    });
    const ac = new AbortController();
    const w1 = admission
      .run(undefined, async () => {}, { writeLockKeys: ["/repo/a", "/repo/b"], signal: ac.signal })
      .catch((e: unknown) => e);
    const w2 = admission.run(undefined, async () => {}, { writeLockKeys: ["/repo/b"] });
    ac.abort();
    expect(await w1).toBeInstanceOf(AbortError);
    // W2 now holds /b and waits for the one slot: it still counts against the cap.
    const w3 = admission.run(undefined, async () => {}, { writeLockKeys: ["/repo/c"] });
    const w4 = admission
      .run(undefined, async () => {}, { writeLockKeys: ["/repo/d"] })
      .catch((e: unknown) => e);
    expect(await w4).toBeInstanceOf(QueueFullError);
    expect(admission.queued).toBeLessThanOrEqual(2);
    releaseX();
    await Promise.all([x, w2, w3]);
  });
});
