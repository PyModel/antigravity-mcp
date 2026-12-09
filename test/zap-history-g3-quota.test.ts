import { describe, expect, it } from "vitest";
import { CooldownRegistry, MemoryCooldownStore, detectQuota } from "../src/quota.js";

/**
 * G3 prototype properties for src/quota.ts (seed 0x5a4150c3).
 * Same Mulberry32 makeRng as test/zap-invariants.test.ts.
 */
const SEED = 0x5a4150c3;

function makeRng(seed = SEED) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    bool: () => next() < 0.5,
  };
}

const UNIT_SEC = { d: 86_400, h: 3600, m: 60, s: 1 } as const;

/** Random reset duration; oracle = sum of unit * value (spec table). */
function genDuration(rng: ReturnType<typeof makeRng>, seps: readonly string[], allowDays: boolean) {
  const parts: string[] = [];
  let seconds = 0;
  for (const u of ["d", "h", "m", "s"] as const) {
    if (u === "d" && !allowDays) continue;
    if (!rng.bool()) continue;
    const n = rng.int(0, u === "d" ? 9 : 59);
    parts.push(`${n}${u}`);
    seconds += n * UNIT_SEC[u];
  }
  if (!parts.length) {
    const n = rng.int(1, 59);
    parts.push(`${n}m`);
    seconds = n * 60;
  }
  return { text: parts.join(rng.pick(seps)), seconds };
}

const QUOTA_LINE = (dur: string) =>
  `E1208 12:00:00 RESOURCE_EXHAUSTED (code 429): model quota reached. Resets in ${dur}.\n`;

describe("G3 quota reset parsing (3f049c2 days, 80044e7 spaced)", () => {
  it("P-G3-RESET-DAYS: compact d/h/m/s resets parse to the summed seconds", () => {
    const rng = makeRng(SEED);
    for (let i = 0; i < 400; i++) {
      const d = genDuration(rng, [""], true);
      const q = detectQuota(QUOTA_LINE(d.text));
      expect(q).not.toBeNull();
      expect({ dur: d.text, seconds: q!.resetSeconds }).toEqual({
        dur: d.text,
        seconds: d.seconds,
      });
    }
  });

  it("P-G3-RESET-SPACED: space-separated resets parse to the summed seconds", () => {
    const rng = makeRng(SEED + 1);
    for (let i = 0; i < 400; i++) {
      const d = genDuration(rng, [" ", "  "], rng.bool());
      const q = detectQuota(QUOTA_LINE(d.text));
      expect(q).not.toBeNull();
      expect({ dur: d.text, seconds: q!.resetSeconds }).toEqual({
        dur: d.text,
        seconds: d.seconds,
      });
    }
  });

  it("P-G3-QUOTA-WORDING (3f049c2): a 429 whose wording is not agy 1.2.x's exact string is still quota", () => {
    const rng = makeRng(SEED + 5);
    const forms = [
      (m: string) => `Error: RESOURCE_EXHAUSTED: ${m}`,
      (m: string) => `upstream returned code 429 for ${m}`,
      (m: string) => `quota exceeded for ${m}`,
      (m: string) => `Quota Exhausted for ${m}`,
    ];
    for (let i = 0; i < 200; i++) {
      const model = rng.pick(["gemini-3.7-flash", "gemini-4-pro", "claude-x"]);
      const line = rng.pick(forms)(model);
      expect({ line, quota: detectQuota(`${line}\n`) !== null }).toEqual({ line, quota: true });
    }
  });

  it("P-G3-RESET-UNKNOWN: an unparseable reset is unknown, never a number", () => {
    for (const junk of ["soon", "later today", "", "-5m", "tomorrow"]) {
      const q = detectQuota(QUOTA_LINE(junk));
      expect({ junk, s: q?.resetSeconds }).toEqual({ junk, s: undefined });
    }
  });
});

/**
 * Cooldown oracle (spec): set(model, r) at time t makes
 *   until[model] = max(liveUntil[model] ?? 0, t + max(isFinite(r) ? r : 900, 60) * 1000)
 * and cooling(model) <=> until[model] > now.
 */
function runCooldownProperty(
  seed: number,
  resetPool: readonly (number | undefined)[],
  ops: number,
) {
  const rng = makeRng(seed);
  for (let round = 0; round < 60; round++) {
    let now = 1_700_000_000_000 + rng.int(0, 1000);
    const reg = new CooldownRegistry(new MemoryCooldownStore(), () => now);
    const oracle = new Map<string, number>();
    const models = ["m-a", "m-b", "m-c"];
    const trace: string[] = [];
    for (let i = 0; i < ops; i++) {
      now += rng.int(0, 90_000);
      const model = rng.pick(models);
      const r = rng.pick(resetPool);
      trace.push(`t+=;set(${model},${r})@${now}`);
      reg.set(model, r);
      const live = (oracle.get(model) ?? 0) > now ? oracle.get(model)! : 0;
      const dur = Number.isFinite(r) ? (r as number) : 900;
      oracle.set(model, Math.max(live, now + Math.max(dur, 60) * 1000));
      now += rng.int(0, 30_000);
      for (const m of models) {
        const expected = (oracle.get(m) ?? 0) > now;
        if (reg.cooling(m) !== expected) {
          expect({ trace, model: m, now, cooling: reg.cooling(m) }).toEqual({
            trace,
            model: m,
            now,
            cooling: expected,
          });
        }
      }
    }
  }
}

describe("G3 cooldown registry (6cbf208 floor, 4529ab6 max/non-finite)", () => {
  it("P-G3-COOL-FLOOR: a recorded cooldown always lasts at least 60s", () => {
    runCooldownProperty(SEED + 2, [0, 1, 5, 30, 59], 1);
  });

  it("P-G3-COOL-MAX: a later shorter reset never shortens a live cooldown", () => {
    runCooldownProperty(SEED + 3, [60, 120, 600, 3600, 7200], 8);
  });

  it("P-G3-COOL-NONFINITE: a non-finite reset falls back to the 15-minute default", () => {
    runCooldownProperty(SEED + 4, [Number.NaN, undefined, 600], 6);
  });
});
