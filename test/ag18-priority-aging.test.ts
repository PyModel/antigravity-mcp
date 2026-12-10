// AG-18: a normal or low run waiting in admission must eventually win over newer
// high-priority runs, instead of starving behind them indefinitely.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Admission, Semaphore, type Priority } from "../src/concurrency.js";

const MIN = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

/** One slot, held until `free()`; queued runs record their start order. */
function harness(admission: Admission) {
  const started: string[] = [];
  const releases: Array<() => void> = [];
  const submit = (id: string, priority: Priority) =>
    admission.run(
      undefined,
      () =>
        new Promise<void>((resolve) => {
          started.push(id);
          releases.push(resolve);
        }),
      { id, priority, lane: "write" },
    );
  const free = async () => {
    releases.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { started, submit, free };
}

describe("AG-18: priority aging in admission", () => {
  it("a normal run that waited past the aging interval starts before a newer high run", async () => {
    const h = harness(new Admission(1, { priorityAgingMs: 10 * MIN }));
    void h.submit("holder", "high");
    await vi.advanceTimersByTimeAsync(0);
    void h.submit("normal-old", "normal");
    await vi.advanceTimersByTimeAsync(11 * MIN);
    void h.submit("high-new", "high");
    await vi.advanceTimersByTimeAsync(0);

    await h.free();
    expect(h.started).toEqual(["holder", "normal-old"]);
  });

  it("continuous high traffic cannot starve a normal run for longer than the aging bound", async () => {
    const h = harness(new Admission(1, { priorityAgingMs: 10 * MIN }));
    void h.submit("holder", "high");
    await vi.advanceTimersByTimeAsync(0);
    void h.submit("normal", "normal");
    // A fresh high run arrives every 3 minutes and each run holds the slot 3 minutes.
    for (let i = 0; i < 40 && !h.started.includes("normal"); i++) {
      void h.submit(`high-${i}`, "high");
      await vi.advanceTimersByTimeAsync(3 * MIN);
      await h.free();
    }
    expect(h.started).toContain("normal");
    expect(h.started.indexOf("normal")).toBeLessThanOrEqual(5);
  });

  it("low runs age one class per interval, and fresh priorities still order strictly", async () => {
    const h = harness(new Admission(1, { priorityAgingMs: 10 * MIN }));
    void h.submit("holder", "high");
    await vi.advanceTimersByTimeAsync(0);
    void h.submit("low-old", "low");
    await vi.advanceTimersByTimeAsync(11 * MIN); // low has aged to normal, not yet high
    void h.submit("high-new", "high");
    void h.submit("normal-new", "normal");
    await vi.advanceTimersByTimeAsync(0);

    await h.free();
    await h.free();
    await h.free();
    expect(h.started).toEqual(["holder", "high-new", "low-old", "normal-new"]);
  });

  it("aging measures the whole admission wait, including time spent behind a write lock", async () => {
    const admission = new Admission(1, { priorityAgingMs: 10 * MIN });
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const job = (id: string) => () =>
      new Promise<void>((resolve) => {
        started.push(id);
        releases.push(resolve);
      });
    const free = async () => {
      releases.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    };
    void admission.run(undefined, job("holder"), {
      id: "holder",
      lane: "write",
      writeLockKey: "/a",
    });
    await vi.advanceTimersByTimeAsync(0);
    // Waits 11 minutes on the /a write lock before it can reach the semaphore.
    void admission.run(undefined, job("normal-locked"), {
      id: "normal-locked",
      priority: "normal",
      lane: "write",
      writeLockKey: "/a",
    });
    await vi.advanceTimersByTimeAsync(11 * MIN);
    void admission.run(undefined, job("high-other"), {
      id: "high-other",
      priority: "high",
      lane: "write",
      writeLockKey: "/b",
    });
    await vi.advanceTimersByTimeAsync(0);
    // The holder frees its slot before its write lock (inner before outer), so the
    // only semaphore waiter at that instant takes it.
    await free();
    expect(started).toEqual(["holder", "high-other"]);

    // A newer high run now competes with the write-lock waiter for the next slot.
    // Aged from admission entry (11 min), the normal run ranks as high and is older.
    void admission.run(undefined, job("high-newer"), {
      id: "high-newer",
      priority: "high",
      lane: "write",
      writeLockKey: "/c",
    });
    await vi.advanceTimersByTimeAsync(0);
    await free();
    expect(started).toEqual(["holder", "high-other", "normal-locked"]);
  });

  it("aging 0 keeps strict priority order, and queuedOrder reports the effective order", async () => {
    const strict = harness(new Admission(1, { priorityAgingMs: 0 }));
    void strict.submit("holder", "high");
    await vi.advanceTimersByTimeAsync(0);
    void strict.submit("normal-old", "normal");
    await vi.advanceTimersByTimeAsync(120 * MIN);
    void strict.submit("high-new", "high");
    await vi.advanceTimersByTimeAsync(0);
    await strict.free();
    expect(strict.started).toEqual(["holder", "high-new"]);

    const sem = new Semaphore(1, { priorityAgingMs: 10 * MIN });
    const hold = await sem.acquire({ lane: "write" });
    void sem.acquire({ id: "n", priority: "normal", lane: "write" });
    await vi.advanceTimersByTimeAsync(11 * MIN);
    void sem.acquire({ id: "h", priority: "high", lane: "write" });
    expect(sem.queuedOrder().map((w) => w.id)).toEqual(["n", "h"]);
    expect(sem.queuePosition("n")).toBe(1);
    hold();
  });
});
