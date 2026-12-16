import { describe, expect, it } from "vitest";
import {
  Admission,
  OverlapMutex,
  pathsOverlap,
  QueueFullError,
  Semaphore,
  type Lane,
  type Priority,
} from "../src/concurrency.js";

/**
 * Zap Track 2 concurrency proofs: exhaustive bounded model checks of Semaphore
 * and OverlapMutex invariants, plus the CON-3 Admission regression proof.
 * Replay: `npx vitest run test/zap-proofs-concurrency.test.ts`.
 */

function* sequences<T>(alpha: readonly T[], depth: number): Generator<readonly T[]> {
  if (depth === 0) {
    yield [];
    return;
  }
  if (alpha.length === 0) return;
  const idx = new Int32Array(depth);
  const buf = new Array<T>(depth).fill(alpha[0]!);
  for (;;) {
    yield buf;
    let d = depth - 1;
    while (d >= 0 && ++idx[d]! === alpha.length) {
      idx[d] = 0;
      buf[d] = alpha[0]!;
      d--;
    }
    if (d < 0) return;
    buf[d] = alpha[idx[d]!]!;
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
// Semaphore.acquire() + .then() settles within 2 microtasks (park -> return -> then).
const flushSem = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

type SemOp =
  | { k: "acq"; lane: Lane; prio: Priority }
  | { k: "relOld" }
  | { k: "relNew" }
  | { k: "abort" }
  | { k: "dbl" };
const SEM_OPS: readonly SemOp[] = [
  { k: "acq", lane: "read", prio: "high" },
  { k: "acq", lane: "read", prio: "low" },
  { k: "acq", lane: "write", prio: "high" },
  { k: "acq", lane: "write", prio: "low" },
  { k: "relOld" },
  { k: "relNew" },
  { k: "abort" },
  { k: "dbl" },
];
const RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

interface SemHandle {
  lane: Lane;
  prio: Priority;
  ac?: AbortController;
  granted: boolean;
  released: boolean;
  aborted: boolean;
  seq: number;
  release?: () => void;
}

async function checkSemaphore(
  limit: number,
  wl: number,
  ops: readonly SemOp[],
): Promise<string | null> {
  let lastAbort = -1;
  for (let i = ops.length - 1; i >= 0; i--) {
    if (ops[i]!.k === "abort") {
      lastAbort = i;
      break;
    }
  }
  const sem = new Semaphore(limit, { maxWriteConcurrency: wl });
  const hs: SemHandle[] = [];
  let seq = 0;
  let lastReleased: SemHandle | undefined;
  for (let step = 0; step < ops.length; step++) {
    const op = ops[step]!;
    const pendingBefore: SemHandle[] = [];
    for (let i = 0; i < hs.length; i++) {
      if (!hs[i]!.granted && !hs[i]!.aborted) pendingBefore.push(hs[i]!);
    }
    let touched = false;
    if (op.k === "acq") {
      // Attach an AbortController whenever a later step in this sequence can abort;
      // this still exercises signal attach/detach on both aborted and normal wakes,
      // while also covering the no-signal path without 300k redundant EventTargets.
      const ac = step < lastAbort ? new AbortController() : undefined;
      const h: SemHandle = {
        lane: op.lane,
        prio: op.prio,
        ac,
        granted: false,
        released: false,
        aborted: false,
        seq: ++seq,
      };
      hs.push(h);
      sem
        .acquire(
          ac
            ? { lane: op.lane, priority: op.prio, signal: ac.signal }
            : { lane: op.lane, priority: op.prio },
        )
        .then(
          (rel) => {
            h.granted = true;
            h.release = rel;
          },
          () => {
            h.aborted = true;
          },
        );
      touched = true;
    } else if (op.k === "relOld" || op.k === "relNew") {
      let h: SemHandle | undefined;
      if (op.k === "relOld") {
        for (let i = 0; i < hs.length; i++) {
          if (hs[i]!.granted && !hs[i]!.released) {
            h = hs[i];
            break;
          }
        }
      } else {
        for (let i = hs.length - 1; i >= 0; i--) {
          if (hs[i]!.granted && !hs[i]!.released) {
            h = hs[i];
            break;
          }
        }
      }
      if (h) {
        h.released = true;
        h.release!();
        lastReleased = h;
        touched = true;
      }
    } else if (op.k === "abort") {
      if (pendingBefore[0]) {
        pendingBefore[0].ac!.abort();
        touched = true;
      }
    } else if (lastReleased) {
      lastReleased.release!();
      touched = true;
    }
    if (!touched) continue;
    await flushSem();
    let holdR = 0;
    let holdW = 0;
    const pending: SemHandle[] = [];
    for (let i = 0; i < hs.length; i++) {
      const h = hs[i]!;
      if (h.granted && !h.released) {
        if (h.lane === "read") holdR++;
        else holdW++;
      } else if (!h.granted && !h.aborted) {
        pending.push(h);
      }
    }
    if (sem.inFlightRead !== holdR || sem.inFlightWrite !== holdW) return `step ${step}: counters`;
    if (holdR + holdW > limit || holdW > wl) return `step ${step}: cap`;
    if (sem.queued !== pending.length) return `step ${step}: queued`;
    for (const p of pending) {
      if (holdR + holdW < limit && (p.lane === "read" || holdW < wl))
        return `step ${step}: lost wakeup`;
    }
    for (const g of pendingBefore) {
      if (!g.granted) continue;
      for (const o of pendingBefore) {
        // Same lane, or a read passed over for a write: a pending read is always eligible.
        const comparable = o.lane === g.lane || (o.lane === "read" && g.lane === "write");
        if (o === g || o.granted || o.aborted || !comparable) continue;
        const better =
          RANK[o.prio] < RANK[g.prio] || (RANK[o.prio] === RANK[g.prio] && o.seq < g.seq);
        if (better) return `step ${step}: seq ${g.seq} jumped seq ${o.seq}`;
      }
    }
  }
  return null;
}

type OvOp = { k: "acq"; roots: string[] } | { k: "relOld" } | { k: "abortOld" } | { k: "abortNew" };
const OV_OPS: readonly OvOp[] = [
  ...[["/a"], ["/a/b"], ["/c"], ["/a/b", "/c"]].map((roots) => ({ k: "acq" as const, roots })),
  { k: "relOld" },
  { k: "abortOld" },
  { k: "abortNew" },
];
const setsOverlap = (a: string[], b: string[]) => a.some((x) => b.some((y) => pathsOverlap(x, y)));

async function checkOverlapMutex(ops: readonly OvOp[]): Promise<string | null> {
  const mx = new OverlapMutex();
  type H = {
    roots: string[];
    ac: AbortController;
    granted: boolean;
    released: boolean;
    aborted: boolean;
    seq: number;
    release?: () => void;
  };
  const hs: H[] = [];
  let seq = 0;
  for (const [step, op] of ops.entries()) {
    const pendingBefore = hs.filter((h) => !h.granted && !h.aborted);
    let touched = false;
    if (op.k === "acq") {
      const h: H = {
        roots: op.roots,
        ac: new AbortController(),
        granted: false,
        released: false,
        aborted: false,
        seq: ++seq,
      };
      hs.push(h);
      const g = gate();
      mx.run(
        op.roots,
        async () => {
          h.granted = true;
          h.release = g.open;
          await g.p;
        },
        { signal: h.ac.signal },
      ).catch(() => {
        if (!h.granted) h.aborted = true;
      });
      touched = true;
    } else if (op.k === "relOld") {
      const h = hs.find((x) => x.granted && !x.released);
      if (h) {
        h.released = true;
        h.release!();
        touched = true;
      }
    } else {
      const p = op.k === "abortOld" ? pendingBefore[0] : pendingBefore[pendingBefore.length - 1];
      if (p) {
        p.ac.abort();
        touched = true;
      }
    }
    if (!touched) continue;
    await flush();
    const held = hs.filter((h) => h.granted && !h.released);
    for (let i = 0; i < held.length; i++)
      for (let j = i + 1; j < held.length; j++)
        if (setsOverlap(held[i]!.roots, held[j]!.roots)) return `step ${step}: overlap`;
    if (mx.held !== held.length) return `step ${step}: held`;
    const pending = hs.filter((h) => !h.granted && !h.aborted);
    if (mx.queued !== pending.length) return `step ${step}: queued`;
    for (const [i, p] of pending.entries()) {
      const blocked =
        held.some((h) => setsOverlap(p.roots, h.roots)) ||
        pending.slice(0, i).some((q) => setsOverlap(p.roots, q.roots));
      if (!blocked) return `step ${step}: lost wakeup`;
    }
    for (const g of pendingBefore.filter((h) => h.granted))
      for (const o of pendingBefore)
        if (o.seq < g.seq && !o.granted && !o.aborted && setsOverlap(o.roots, g.roots))
          return `step ${step}: overtake`;
  }
  return null;
}

describe("Zap proofs: admission control", () => {
  it("CON-1 Semaphore: every 8^5 op sequence x 4 (limit, writeLimit) keeps caps, exact accounting, no lost wakeup, (priority, FIFO) handover within a lane and read-over-write", async () => {
    let n = 0;
    for (const [limit, wl] of [
      [1, 1],
      [2, 1],
      [2, 2],
      [3, 1],
    ] as const) {
      for (const ops of sequences(SEM_OPS, 5)) {
        const bad = await checkSemaphore(limit, wl, ops);
        if (bad) throw new Error(`limit=${limit} wl=${wl} ${JSON.stringify(ops)}: ${bad}`);
        n++;
      }
    }
    expect(n).toBe(4 * 8 ** 5);
  }, 20_000);

  it("CON-2 OverlapMutex: every 7^5 op sequence keeps exclusion, no lost wakeup, no overtaking an overlapping waiter", async () => {
    let n = 0;
    for (const ops of sequences(OV_OPS, 5)) {
      const bad = await checkOverlapMutex(ops);
      if (bad) throw new Error(`${JSON.stringify(ops)}: ${bad}`);
      n++;
    }
    expect(n).toBe(7 ** 5);
  }, 20_000);

  // CON-3: was refuted; Admission now counts in-transit admitted runs against the cap.
  it("CON-3 AGY_MAX_QUEUE_DEPTH is a hard cap even while a run moves between admission stages", async () => {
    const adm = new Admission(2, { maxQueueDepth: 1 });
    const gA = gate();
    const gC = gate();
    const A = adm.run("c", () => gA.p);
    const C = adm.run(undefined, () => gC.p, { lane: "write", writeLockKeys: ["/r"] });
    await Promise.resolve();
    const B = adm.run("c", async () => "B", { lane: "write", writeLockKeys: ["/r"] });
    await Promise.resolve();
    await expect(
      adm.run(undefined, async () => 0, { lane: "write", writeLockKeys: ["/r"] }),
    ).rejects.toBeInstanceOf(QueueFullError);
    gA.open();
    let D: Promise<unknown> | undefined;
    let maxQueued = 0;
    for (let i = 0; i < 50; i++) {
      await Promise.resolve();
      if (!D && adm.queued === 0) {
        D = adm
          .run(undefined, async () => "D", { lane: "write", writeLockKeys: ["/r"] })
          .catch((e) => e);
      }
      maxQueued = Math.max(maxQueued, adm.queued);
    }
    gC.open();
    await Promise.all([A, B, C, D]);
    expect(maxQueued).toBeLessThanOrEqual(1);
  });
});
