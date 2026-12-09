import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exhaustedGroupFor, groupSiblingsFor, type AccountQuota } from "../src/account-quota.js";
import {
  Admission,
  OverlapMutex,
  pathsOverlap,
  QueueFullError,
  Semaphore,
  type Lane,
  type Priority,
} from "../src/concurrency.js";
import { sandboxConfinement } from "../src/confine.js";
import { executeFanout } from "../src/delegation-fanout.js";
import {
  canSafelyRepeat,
  type Delegation,
  type DelegationRequest,
} from "../src/delegation-types.js";
import { redact } from "../src/egress.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { completedFromRunRecord, LiveRunTracker, scrubPreview } from "../src/live-runs.js";
import { ModelRegistry, parseListing } from "../src/models.js";
import {
  CooldownRegistry,
  DEFAULT_COOLDOWN_SEC,
  detectQuota,
  MemoryCooldownStore,
  MIN_COOLDOWN_SEC,
  parseResetDuration,
} from "../src/quota.js";
import { matchesExcludedFamily, resolveRoute } from "../src/routing.js";
import { clipPartialOutput, RunManager } from "../src/run-manager.js";
import {
  FileRunStore,
  isTerminalState,
  MemoryRunStore,
  PROCESS_BOOT_ID,
  type RunRecord,
  type RunState,
} from "../src/run-store.js";
import { GEMINI4_LISTING } from "./gemini4-fixture.js";
import { testConfig } from "./support.js";

/**
 * Zap Track 2 proofs: exhaustive bounded model checks and finite-domain
 * enumerations of implicit invariants, plus `it.fails` pins for refuted ones
 * (each flips to a failure once its fix lands; convert it to `it` then).
 * Replay: `npx vitest run test/zap-proofs.test.ts`. No randomness except the
 * seeded generators below.
 */

const temps: string[] = [];
function tempDir(prefix = "agy-proof-"): string {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  temps.push(d);
  return d;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function seeded(seed: number) {
  let s = seed >>> 0;
  return (n: number) => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

function* sequences<T>(alpha: readonly T[], depth: number): Generator<T[]> {
  if (depth === 0) {
    yield [];
    return;
  }
  for (const prefix of sequences(alpha, depth - 1)) for (const a of alpha) yield [...prefix, a];
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

// ---------------------------------------------------------------- concurrency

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
  ac: AbortController;
  granted: boolean;
  released: boolean;
  aborted: boolean;
  seq: number;
  release?: () => void;
}

async function checkSemaphore(limit: number, wl: number, ops: SemOp[]): Promise<string | null> {
  const sem = new Semaphore(limit, { maxWriteConcurrency: wl });
  const hs: SemHandle[] = [];
  let seq = 0;
  let lastReleased: SemHandle | undefined;
  for (const [step, op] of ops.entries()) {
    const pendingBefore = hs.filter((h) => !h.granted && !h.aborted);
    if (op.k === "acq") {
      const h: SemHandle = {
        lane: op.lane,
        prio: op.prio,
        ac: new AbortController(),
        granted: false,
        released: false,
        aborted: false,
        seq: ++seq,
      };
      hs.push(h);
      sem.acquire({ lane: op.lane, priority: op.prio, signal: h.ac.signal }).then(
        (rel) => {
          h.granted = true;
          h.release = rel;
        },
        () => {
          h.aborted = true;
        },
      );
    } else if (op.k === "relOld" || op.k === "relNew") {
      const live = hs.filter((h) => h.granted && !h.released);
      const h = op.k === "relOld" ? live[0] : live[live.length - 1];
      if (h) {
        h.released = true;
        h.release!();
        lastReleased = h;
      }
    } else if (op.k === "abort") {
      pendingBefore[0]?.ac.abort();
    } else {
      lastReleased?.release!();
    }
    await flush();
    const holdR = hs.filter((h) => h.granted && !h.released && h.lane === "read").length;
    const holdW = hs.filter((h) => h.granted && !h.released && h.lane === "write").length;
    if (sem.inFlightRead !== holdR || sem.inFlightWrite !== holdW) return `step ${step}: counters`;
    if (holdR + holdW > limit || holdW > wl) return `step ${step}: cap`;
    const pending = hs.filter((h) => !h.granted && !h.aborted);
    if (sem.queued !== pending.length) return `step ${step}: queued`;
    for (const p of pending) {
      if (holdR + holdW < limit && (p.lane === "read" || holdW < wl))
        return `step ${step}: lost wakeup`;
    }
    for (const g of pendingBefore.filter((h) => h.granted)) {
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

async function checkOverlapMutex(ops: OvOp[]): Promise<string | null> {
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
    } else if (op.k === "relOld") {
      const h = hs.find((x) => x.granted && !x.released);
      if (h) {
        h.released = true;
        h.release!();
      }
    } else {
      const p = op.k === "abortOld" ? pendingBefore[0] : pendingBefore[pendingBefore.length - 1];
      p?.ac.abort();
    }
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
  });

  it("CON-2 OverlapMutex: every 7^5 op sequence keeps exclusion, no lost wakeup, no overtaking an overlapping waiter", async () => {
    let n = 0;
    for (const ops of sequences(OV_OPS, 5)) {
      const bad = await checkOverlapMutex(ops);
      if (bad) throw new Error(`${JSON.stringify(ops)}: ${bad}`);
      n++;
    }
    expect(n).toBe(7 ** 5);
  });

  // CON-3: refuted. Flip to `it` after Admission counts in-transit admitted runs.
  it.fails(
    "CON-3 AGY_MAX_QUEUE_DEPTH is a hard cap even while a run moves between admission stages",
    async () => {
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
    },
  );
});

// ---------------------------------------------------------------- redaction

const SECRETS = [
  "sk-abcdefghijklmnopqrstuvwx",
  "sk_live_abcdefghijklmnop12",
  "ghp_abcdefghijklmnopqrstuvwxyz01",
  "glpat-abcdefghijklmnopqrst",
  "npm_abcdefghijklmnopqrstuvwxyz0123",
  "AKIAIOSFODNN7EXAMPLE",
  "AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz012345",
  "xoxb-1234567890-abcdef",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890",
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----",
];
const ATOMS = [
  ...SECRETS,
  ...[
    " ",
    "\n",
    '"',
    "'",
    ",",
    ";",
    "(",
    ")",
    "=",
    ": ",
    "x",
    "_",
    "-",
    ".",
    "/",
    "@",
    "[redacted]",
  ],
  ...[
    "API_KEY=",
    '"password": "',
    "TOKEN: ",
    "postgres://u:",
    "https://a:b@h/",
    "SECRET=",
    "[redacted",
    "]",
  ],
  ...["PRIVATE KEY", "eyJ", "sk-", "ghp_", "hunter2222xx", "AKIA", "\r\n"],
];

describe("Zap proofs: egress redaction", () => {
  it("EGR-1 redact is text-idempotent on 6000 seeded compositions of secrets, markers and separators", () => {
    const r = seeded(0x5a4e01);
    for (let i = 0; i < 6000; i++) {
      let x = "";
      for (let j = r(9); j > 0; j--) x += ATOMS[r(ATOMS.length)];
      const once = redact(x).text;
      expect(redact(once).text, JSON.stringify(x)).toBe(once);
    }
  });

  it("EGR-3 no listed secret survives between any pair of 13 delimiters", () => {
    const delims = [" ", "\n", '"', "'", ",", ";", "(", ")", "\t", "<", ">", "|", "`"];
    for (const s of SECRETS) {
      const core = s.includes("PRIVATE KEY") ? "MIIEabc" : s.slice(0, 12);
      for (const L of delims)
        for (const R of delims) expect(redact(`pre${L}${s}${R}post`).text).not.toContain(core);
    }
  });

  it("EGR-7 clipPartialOutput is a suffix of the redacted text and within budget", () => {
    const r = seeded(0x5a4e07);
    for (let i = 0; i < 1500; i++) {
      let x = "";
      for (let j = r(11); j > 0; j--) x += ATOMS[r(ATOMS.length)];
      const full = redact(x).text;
      for (const max of [1, 17, 200]) {
        const clipped = clipPartialOutput(x, true, max);
        expect(clipped.length).toBeLessThanOrEqual(max);
        expect(full.endsWith(clipped)).toBe(true);
      }
    }
  });

  // EGR-5: refuted. Streaming partials are redacted per accumulated prefix; an open PEM block passes.
  it.fails(
    "EGR-5 a streamed, not-yet-terminated private key block never reaches partialOutput or the live preview",
    () => {
      const body = "MIIEowIBAAKCAQEA7bq0secretbodysecretbody";
      const prefix = `key:\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n`;
      expect(clipPartialOutput(prefix, true)).not.toContain(body);
      expect(scrubPreview(prefix, true)).not.toContain(body.slice(0, 20));
    },
  );

  // EGR-2: refuted. URL-credential markers are re-counted; ASSIGNED_SECRET markers are not.
  it.fails(
    "EGR-2 redaction count is idempotent (a second pass over redacted text counts 0)",
    () => {
      expect(redact(redact("postgres://admin:supersecret@db/prod").text).count).toBe(0);
    },
  );
});

// ---------------------------------------------------------------- run state machine

const META = {
  tool: "delegate",
  lane: "read" as const,
  priority: "normal" as const,
  cwd: "/tmp",
  timeoutSec: 60,
};
const okDelegation = (o: Partial<Delegation> = {}): Delegation => ({
  output: "done",
  attempts: [],
  timedOut: false,
  deniedActions: [],
  usage: { ...EMPTY_USAGE },
  numTurns: 1,
  warm: false,
  redactions: 0,
  ...o,
});

class TraceStore extends MemoryRunStore {
  readonly trace = new Map<string, RunState[]>();
  override save(r: RunRecord) {
    const t = this.trace.get(r.runId) ?? [];
    if (t[t.length - 1] !== r.state) t.push(r.state);
    this.trace.set(r.runId, t);
    super.save(r);
  }
}
const NEXT: Partial<Record<RunState, RunState[]>> = {
  queued: ["running", "completed", "failed", "timed_out", "cancelled"],
  running: ["completed", "failed", "timed_out", "cancelled"],
};

describe("Zap proofs: run lifecycle", () => {
  it("RUN-1 every outcome x cancel point x markRunning persists a path queued -> running? -> terminal and leaves no live handle", async () => {
    for (const out of ["ok", "timeout", "throw", "abortErr"] as const)
      for (const c of ["never", "queued", "running"] as const)
        for (const mark of [false, true]) {
          const store = new TraceStore();
          const rm = new RunManager(store, true, () => 1_000_000);
          const run = gate();
          const fin = gate();
          const h = rm.start(META, async (ctx) => {
            await run.p;
            if (mark) ctx.markRunning("m");
            await fin.p;
            if (out === "ok") return okDelegation();
            if (out === "timeout") return okDelegation({ timedOut: true });
            if (out === "abortErr") throw Object.assign(new Error("x"), { name: "AbortError" });
            throw new Error("boom");
          });
          if (c === "queued") void rm.cancel({ runId: h.runId });
          run.open();
          await Promise.resolve();
          if (c === "running") void rm.cancel({ runId: h.runId });
          fin.open();
          await h.promise.catch(() => {});
          const tr = store.trace.get(h.runId)!;
          expect(tr[0]).toBe("queued");
          for (let i = 1; i < tr.length; i++) expect(NEXT[tr[i - 1]!] ?? []).toContain(tr[i]);
          expect(isTerminalState(tr[tr.length - 1]!)).toBe(true);
          expect(rm.liveHandle(h.runId)).toBeUndefined();
        }
  });

  // RUN-2: refuted. shutdown() persists cancelled; a resolution racing it overwrites the terminal state.
  it.fails("RUN-2 a terminal state is never overwritten", async () => {
    const store = new TraceStore();
    const rm = new RunManager(store, true, () => 1);
    const fin = gate();
    const h = rm.start(META, async (ctx) => {
      ctx.markRunning();
      await fin.p;
      return okDelegation();
    });
    await Promise.resolve();
    rm.shutdown();
    fin.open();
    await h.promise;
    expect(store.trace.get(h.runId)).toEqual(["queued", "running", "cancelled"]);
  });

  // RUN-3: refuted at the RunManager API. Reachability from runner callbacks is unproved.
  it.fails(
    "RUN-3 callbacks arriving after settlement do not rewrite the persisted record",
    async () => {
      const store = new MemoryRunStore();
      let t = 1_000_000;
      const rm = new RunManager(store, true, () => t);
      let late!: (s: string) => void;
      const h = rm.start(META, async (ctx) => {
        late = ctx.onPartialText;
        return okDelegation();
      });
      await h.promise;
      t += 10_000;
      late("late chunk");
      expect(store.get(h.runId)!.partialOutput).toBeUndefined();
    },
  );

  it.skipIf(!(process.ppid > 0))(
    "RUN-4 characterization: an orphan whose dead owner PID now belongs to a live process is not healed",
    () => {
      const store = new FileRunStore(tempDir());
      const base = { ...META, enqueuedAt: 1, state: "running" as const };
      store.save({ ...base, runId: "run_orphan_self", pid: process.pid, bootId: "crashed" });
      store.save({ ...base, runId: "run_orphan_ppid", pid: process.ppid, bootId: "crashed" });
      expect(store.get("run_orphan_self")!.state).toBe("interrupted");
      expect(store.get("run_orphan_ppid")!.state).toBe("running");
    },
  );

  it("RUN-5 prune keeps all active runs and exactly the newest <= max terminal runs inside retention (File == Memory == oracle)", () => {
    const r = seeded(7);
    const STATES: RunState[] = [
      "queued",
      "running",
      "completed",
      "failed",
      "timed_out",
      "cancelled",
      "interrupted",
    ];
    const now = 10_000_000_000;
    const cutoff = now - 168 * 3_600_000;
    for (let trial = 0; trial < 30; trial++) {
      const max = 1 + r(4);
      const recs = Array.from({ length: 1 + r(9) }, (_, i): RunRecord => {
        const state = STATES[r(STATES.length)]!;
        const enqueuedAt = now - r(400) * 3_600_000 - i;
        return {
          ...META,
          runId: `run_p${trial}_${i}`,
          pid: process.pid,
          bootId: PROCESS_BOOT_ID,
          state,
          enqueuedAt,
          ...(isTerminalState(state) && r(2)
            ? { finishedAt: enqueuedAt + r(100) * 3_600_000 }
            : {}),
        };
      });
      const dir = tempDir();
      const file = new FileRunStore(dir, { maxRecords: max, retentionHours: 168 });
      const mem = new MemoryRunStore({ maxRecords: max, retentionHours: 168 });
      for (const rec of recs) {
        file.save(rec);
        mem.save(rec);
      }
      file.prune(now);
      mem.prune(now);
      let k = 0;
      const want = [...recs]
        .sort((a, b) => b.enqueuedAt - a.enqueuedAt)
        .filter(
          (rec) =>
            !isTerminalState(rec.state) ||
            ((k += 1), (rec.finishedAt ?? rec.enqueuedAt) >= cutoff && k <= max),
        )
        .map((rec) => rec.runId)
        .sort();
      const onDisk = readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.slice(0, -5))
        .sort();
      expect(onDisk).toEqual(want);
      expect(
        mem
          .list(1e9)
          .map((rec) => rec.runId)
          .sort(),
      ).toEqual(want);
    }
  });
});

// ---------------------------------------------------------------- fan-out vs live tracker

type LegOutcome = "ok" | "timed_out" | "error";
async function fanoutStatuses(outcomes: LegOutcome[], cancelAfterFirst = false) {
  const runs = new RunManager(new MemoryRunStore(), true, () => 1000);
  const live = new LiveRunTracker(true, () => 1000);
  let parentId = "";
  const req = {
    tool: { name: "delegate_many" },
    args: {},
    cwd: "/tmp",
    timeoutSec: 60,
  } as unknown as DelegationRequest;
  const done = executeFanout({
    req,
    legs: outcomes.map((_, i) => ({ label: `leg${i}`, prompt: `p${i}` })),
    models: new ModelRegistry(async () => ""),
    liveRuns: live,
    runs,
    now: () => 1000,
    runLeg: async (legReq) => {
      parentId = legReq.fanoutParent!.runId;
      const i = legReq.fanoutParent!.legIndex;
      if (cancelAfterFirst && i > 0) {
        await new Promise<void>((_, rej) =>
          legReq.signal!.addEventListener("abort", () => rej(new Error("cancelled")), {
            once: true,
          }),
        );
      }
      if (outcomes[i] === "error") throw new Error("leg failed");
      return okDelegation({ timedOut: outcomes[i] === "timed_out" });
    },
  });
  if (cancelAfterFirst) {
    await flush();
    await runs.cancel({ runId: parentId });
  }
  await done.catch(() => {});
  const rec = runs.get(parentId)!;
  return {
    rmState: rec.state,
    rmStatus: completedFromRunRecord(rec).status,
    liveStatus: live.recentRuns().find((x) => x.runId === parentId)!.status,
  };
}

describe("Zap proofs: get_run and agy_status agree", () => {
  it("LIVE-1 every non-empty set of leg outcomes (all 3^1+3^2+3^3 vectors cover all 7 classes) maps to one status on both surfaces", async () => {
    const vectors: LegOutcome[][] = [];
    const grow = (acc: LegOutcome[]) => {
      if (acc.length) vectors.push(acc);
      if (acc.length < 3) for (const o of ["ok", "timed_out", "error"] as const) grow([...acc, o]);
    };
    grow([]);
    expect(vectors).toHaveLength(39);
    for (const v of vectors) {
      const s = await fanoutStatuses(v);
      expect(s.liveStatus, v.join(",")).toBe(s.rmStatus);
    }
  });

  // LIVE-2: refuted. A cancelled parent with one answered leg reads 'ok' in agy_status.
  it.fails("LIVE-2 a cancelled fan-out parent is not reported 'ok' by agy_status", async () => {
    const s = await fanoutStatuses(["ok", "ok"], true);
    expect(s.rmState).toBe("cancelled");
    expect(s.liveStatus).toBe(s.rmStatus);
  });
});

// ---------------------------------------------------------------- routing and retry policy

const CHAIN = [
  "gemini-neon@latest-high",
  "gemini-carbon@latest-high",
  "gemini-hydrogen@latest-high",
  "claude-opus@latest-high",
];

describe("Zap proofs: routing and retry", () => {
  it("ROUTE-2 real listing: no family/vendor/id needle x effort x preference yields an excluded candidate", async () => {
    const models = new ModelRegistry(
      async () => `${GEMINI4_LISTING}claude-opus-5-5-high\tClaude Opus 5.5 (High)\n`,
    );
    const avail = (await models.available())!;
    const needles = [
      ...new Set(avail.map((m) => m.family)),
      "gemini",
      "claude",
      ...avail.slice(0, 6).map((m) => m.id),
    ];
    let checked = 0;
    for (const needle of needles)
      for (const effort of [undefined, "low", "medium", "high", "xhigh", "max"] as const)
        for (const pref of [null, { model: avail[0]!.id, setAt: "" }]) {
          const route = await resolveRoute(
            {
              toolName: "adversarial_review",
              chain: CHAIN,
              excludeFamilies: [needle],
              ...(effort ? { effort } : {}),
            },
            pref,
            testConfig,
            models,
          ).catch(() => undefined);
          if (!route) continue;
          const fam = avail.find((m) => m.id === needle)?.family ?? needle;
          for (const c of route.candidates) {
            const info = avail.find((m) => m.id === c.model)!;
            expect(matchesExcludedFamily(info, [fam]), `${needle}/${effort}/${c.model}`).toBe(
              false,
            );
          }
          checked++;
        }
    expect(checked).toBeGreaterThan(50);
  });

  // ROUTE-1: refuted. Exclusion fails open when the listing cannot be read.
  it.fails("ROUTE-1 family exclusion fails closed when `agy models` is unreadable", async () => {
    const models = new ModelRegistry(async () => {
      throw new Error("agy models failed");
    });
    await expect(
      resolveRoute(
        { toolName: "adversarial_review", chain: CHAIN, excludeFamilies: ["gemini-neon"] },
        null,
        testConfig,
        models,
      ),
    ).rejects.toThrow();
  });

  it("POL-1 canSafelyRepeat equals its documented rule on all 432 input classes; write-lane repeats only zero-turn failures", () => {
    let n = 0;
    for (const numTurns of [0, 1, undefined])
      for (const partialOutput of ["", "x"])
        for (const usageKnown of [false, true])
          for (const usage of [undefined, { totalTokens: 0 }, { totalTokens: 5 }])
            for (const ro of [false, true])
              for (const moved of [true, false, undefined])
                for (const enforced of [false, true]) {
                  const got = canSafelyRepeat(
                    { numTurns, partialOutput, usageKnown, usage },
                    ro,
                    moved,
                    enforced,
                  );
                  const zeroTurn =
                    numTurns === 0 &&
                    !partialOutput &&
                    usageKnown &&
                    (!usage || usage.totalTokens === 0);
                  const roSafe = ro && !partialOutput && (moved === false || enforced);
                  expect(got).toBe(moved !== true && (zeroTurn || roSafe));
                  if (!ro && got) expect(zeroTurn).toBe(true);
                  n++;
                }
    expect(n).toBe(432);
  });
});

// ---------------------------------------------------------------- quota and cooldowns

describe("Zap proofs: quota", () => {
  it("QUO-1 parseResetDuration accepts exactly the strictly ordered d<h<m<s shapes (all 340 unit sequences of length <= 4)", () => {
    const UNITS = ["d", "h", "m", "s"];
    const MUL: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };
    let n = 0;
    const visit = (seq: string[]) => {
      if (seq.length) {
        n++;
        const nums = seq.map((_, i) => 7 + i * 13);
        const text = seq.map((u, i) => `${nums[i]}${u}`).join(" ");
        const ordered = seq.every(
          (u, i) => i === 0 || UNITS.indexOf(u) > UNITS.indexOf(seq[i - 1]!),
        );
        expect(parseResetDuration(text)).toBe(
          ordered ? seq.reduce((a, u, i) => a + nums[i]! * MUL[u]!, 0) : undefined,
        );
      }
      if (seq.length < 4) for (const u of UNITS) visit([...seq, u]);
    };
    visit([]);
    expect(n).toBe(340);
    // Consequence: the capture regex accepts orders the parser rejects -> silent default cooldown.
    expect(detectQuota("RESOURCE_EXHAUSTED (code 429). Resets in 30m2h.")).toEqual({
      resetText: undefined,
      resetSeconds: undefined,
    });
  });

  it("QUO-3 CooldownRegistry matches a max-expiry reference model (300 seeds x 60 ops, MemoryCooldownStore)", () => {
    const RESETS = [undefined, NaN, Infinity, -5, 0, 1, 59, 61, 900, 3600];
    const STEPS = [0, 1, 500, 59_999, 60_000, 900_000];
    for (let seed = 1; seed <= 300; seed++) {
      const r = seeded(seed);
      let t = 1_700_000_000_000;
      const reg = new CooldownRegistry(new MemoryCooldownStore(), () => t);
      const ref = new Map<string, number>();
      for (let i = 0; i < 60; i++) {
        if (r(3) === 0) t += STEPS[r(STEPS.length)]!;
        else {
          const m = ["a", "b", "c"][r(3)]!;
          const reset = RESETS[r(RESETS.length)];
          const d =
            Math.max(Number.isFinite(reset) ? reset! : DEFAULT_COOLDOWN_SEC, MIN_COOLDOWN_SEC) *
            1000;
          const prev = ref.get(m);
          ref.set(m, Math.max(prev !== undefined && prev > t ? prev : 0, t + d));
          reg.set(m, reset);
        }
        for (const m of ["a", "b", "c"]) {
          const until = ref.get(m);
          expect(reg.cooling(m)).toBe(until !== undefined && until > t);
        }
      }
    }
  });
  it("AQ-1 a model is always its own group sibling; exhaustion and resetSeconds >= 1 follow the bucket snapshot", () => {
    const avail = parseListing(
      "m-pro-high\tModel Pro (High)\nm-pro-low\tModel Pro (Low)\nm-lite\tModel Lite\n",
    );
    const now = 1_700_000_000_000;
    for (const id of avail.map((m) => m.id))
      for (const frac of [0, 0.5, 1])
        for (const reset of [undefined, now - 1000, now, now + 1, now + 3_600_000]) {
          const q: AccountQuota = {
            available: true,
            groups: [
              {
                name: "G",
                description: "Models within this group: Model Pro, Model Lite.",
                buckets: [
                  {
                    name: "5h",
                    remainingFraction: frac,
                    ...(reset !== undefined ? { resetTime: new Date(reset).toISOString() } : {}),
                    disabled: false,
                  },
                ],
              },
            ],
          };
          const g = groupSiblingsFor(id, avail, q, now)!;
          expect(g.siblings).toContain(id);
          if (g.resetSeconds !== undefined) expect(g.resetSeconds).toBeGreaterThanOrEqual(1);
          expect(g.exhausted).toBe(frac === 0 && !(reset !== undefined && reset <= now));
          expect(Boolean(exhaustedGroupFor(id, avail, q, now))).toBe(g.exhausted);
        }
  });
});

// ---------------------------------------------------------------- confinement profiles

interface Rule {
  allow: boolean;
  unlinkOnly: boolean;
  filters: ((p: string) => boolean)[] | null;
}

function evaluateProfile(args: string[]) {
  const params = new Map<string, string>();
  let i = 0;
  for (; args[i] === "-D"; i += 2) {
    const [k, ...v] = args[i + 1]!.split("=");
    params.set(k!, v.join("="));
  }
  expect(args[i]).toBe("-p");
  const profile = args[i + 1]!;
  const referenced = new Set([...profile.matchAll(/\(param "([A-Z_0-9]+)"\)/g)].map((m) => m[1]!));
  const rules: Rule[] = profile
    .split("\n")
    .slice(1)
    .map((line) => {
      if (line === "(allow default)") return { allow: true, unlinkOnly: false, filters: null };
      if (line === "(deny file-write*)") return { allow: false, unlinkOnly: false, filters: null };
      const filters: ((p: string) => boolean)[] = [];
      for (const m of line.matchAll(/\((subpath|literal) \(param "([A-Z_0-9]+)"\)\)/g)) {
        const v = params.get(m[2]!)!;
        filters.push(m[1] === "subpath" ? (p) => p === v || p.startsWith(`${v}/`) : (p) => p === v);
      }
      for (const m of line.matchAll(/\(literal "([^"]+)"\)/g)) filters.push((p) => p === m[1]);
      for (const m of line.matchAll(/\(regex #"([^"]+)"\)/g)) {
        const re = new RegExp(m[1]!);
        filters.push((p) => re.test(p));
      }
      return {
        allow: line.startsWith("(allow"),
        unlinkOnly: line.includes("file-write-unlink"),
        filters,
      };
    });
  /** Seatbelt: the last matching rule decides. */
  const writable = (op: "write" | "unlink", p: string) => {
    let res = true;
    for (const r of rules) {
      if (r.unlinkOnly && op !== "unlink") continue;
      if (r.filters === null || r.filters.some((f) => f(p))) res = r.allow;
    }
    return res;
  };
  return { params, referenced, writable };
}

function confineFixture() {
  const base = tempDir("agy-proof-cf-");
  const repo = path.join(base, "repo");
  const scratch = path.join(repo, "scratch");
  const state = path.join(repo, ".gemini");
  const outside = path.join(base, "outside");
  mkdirSync(scratch, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(outside);
  const link = path.join(base, "repo-link");
  symlinkSync(repo, link);
  return { base, repo, scratch, state, outside, link };
}

describe("Zap proofs: Seatbelt profiles", () => {
  it("CF-1 every (param X) has a -D X= define and every define is referenced, across modes and shapes", () => {
    const f = confineFixture();
    for (const mode of ["workspace", "strict"] as const)
      for (const roots of [
        [f.repo],
        [f.link],
        [f.repo, f.outside],
        [path.join(f.repo, "missing/deep")],
      ])
        for (const wd of [undefined, [f.scratch]]) {
          const { args } = sandboxConfinement([f.state], { mode }).wrap(
            "agy",
            ["-x"],
            roots,
            wd ? { writableDirs: wd } : undefined,
          );
          const { params, referenced } = evaluateProfile(args);
          expect([...referenced].sort()).toEqual([...params.keys()].sort());
        }
    for (const scope of ["workspace", "paths"] as const)
      for (const denyRoots of [[], [f.repo], [f.link]]) {
        const { args } = sandboxConfinement([f.state]).wrapWrite!("agy", [], {
          scope,
          denyRoots,
          allowedDirs: scope === "workspace" ? [f.repo] : [],
          allowedFiles: scope === "paths" ? [path.join(f.repo, "a.txt")] : [],
        });
        const { params, referenced } = evaluateProfile(args);
        expect([...referenced].sort()).toEqual([...params.keys()].sort());
      }
  });

  it("CF-2 read-only: root writes denied in both spellings, carve-outs and state allowed, ancestor unlink denied", () => {
    const f = confineFixture();
    for (const mode of ["workspace", "strict"] as const)
      for (const root of [f.repo, f.link]) {
        const { args } = sandboxConfinement([f.state], { mode }).wrap("agy", [], [root], {
          writableDirs: [f.scratch],
        });
        const { writable } = evaluateProfile(args);
        expect(writable("write", f.repo)).toBe(false);
        expect(writable("write", path.join(f.repo, "src/a.ts"))).toBe(false);
        expect(writable("write", path.join(f.scratch, "t.txt"))).toBe(true);
        expect(writable("write", path.join(f.state, "conv.db"))).toBe(true);
        expect(writable("unlink", f.base)).toBe(false);
        expect(writable("write", "/etc/agy-proof")).toBe(mode === "workspace");
        expect(writable("write", "/dev/null")).toBe(true);
      }
  });

  it("CF-3 write-scoped: allowed file writable, deny root beats base temp dir, everything else denied", () => {
    const f = confineFixture();
    const allowed = path.join(f.repo, "a.txt");
    const { args } = sandboxConfinement([f.state]).wrapWrite!("agy", [], {
      scope: "paths",
      denyRoots: [f.repo],
      allowedDirs: [],
      allowedFiles: [allowed],
    });
    const { writable } = evaluateProfile(args);
    expect(writable("write", allowed)).toBe(true);
    expect(writable("write", path.join(f.repo, "b.txt"))).toBe(false);
    expect(writable("write", path.join(f.state, "x"))).toBe(true);
    expect(writable("write", "/etc/hosts")).toBe(false);
    expect(writable("unlink", f.base)).toBe(false);
  });
});
