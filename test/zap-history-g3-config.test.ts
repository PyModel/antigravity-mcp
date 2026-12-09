import { describe, expect, it } from "vitest";
import * as config from "../src/config.js";

/**
 * G3 prototype properties for src/config.ts (seed 0x5a4150c7). config.ts is an
 * IN-FLIGHT file: re-validate after the lane merges.
 * Oracle: spec tables written from the documented contract, not from the code.
 */
const SEED = 0x5a4150c7;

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

const TRUE = ["true", "1", "yes", "on"];
const FALSE = ["false", "0", "no", "off"];
const JUNK = ["ture", "enable", "2", "-1", "y", "n", "nope", "truee", "0.0", "f"];

/** Random casing + surrounding whitespace of a token. */
function spell(rng: ReturnType<typeof makeRng>, token: string): string {
  const cased = [...token].map((c) => (rng.bool() ? c.toUpperCase() : c)).join("");
  return `${rng.pick(["", " ", "\t"])}${cased}${rng.pick(["", " "])}`;
}

type Outcome = { ok: true; value: unknown } | { ok: false };
function outcome(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch {
    return { ok: false };
  }
}

describe("G3 strict configuration", () => {
  it("P-G3-CONFIG-BOOL (3f049c2): AGY_SKIP_PERMISSIONS / AGY_SANDBOX accept every boolean spelling and refuse junk", () => {
    const rng = makeRng(SEED);
    for (let i = 0; i < 300; i++) {
      const name = rng.pick(["AGY_SKIP_PERMISSIONS", "AGY_SANDBOX"] as const);
      const field = name === "AGY_SKIP_PERMISSIONS" ? "skipPermissions" : "sandbox";
      const fallback = name === "AGY_SKIP_PERMISSIONS";
      const cls = rng.int(0, 3);
      const raw =
        cls === 0
          ? spell(rng, rng.pick(TRUE))
          : cls === 1
            ? spell(rng, rng.pick(FALSE))
            : cls === 2
              ? rng.pick(JUNK)
              : "";
      const want: Outcome =
        cls === 0
          ? { ok: true, value: true }
          : cls === 1
            ? { ok: true, value: false }
            : cls === 2
              ? { ok: false }
              : { ok: true, value: fallback };
      const got = outcome(
        () => (config.loadConfig({ [name]: raw }) as unknown as Record<string, unknown>)[field],
      );
      expect({ name, raw, got }).toEqual({ name, raw, got: want });
    }
  });

  it("P-G3-CONFIG-DURATION (6cbf208): AGY_TIMEOUT accepts only plain decimal 1..604800", () => {
    const rng = makeRng(SEED + 1);
    const pool = () =>
      rng.pick([
        String(rng.int(1, 604_800)),
        String(rng.int(604_801, 9_999_999_999)),
        "0",
        "-5",
        "1e3",
        "0x10",
        ` ${rng.int(1, 99)} `,
        "12.5",
        "+30",
        "3_600",
        "Infinity",
      ]);
    for (let i = 0; i < 300; i++) {
      const raw = pool();
      const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
      const want: Outcome =
        Number.isSafeInteger(n) && n >= 1 && n <= 604_800 ? { ok: true, value: n } : { ok: false };
      const got = outcome(() => config.loadConfig({ AGY_TIMEOUT: raw }).defaultTimeoutSec);
      expect({ raw, got }).toEqual({ raw, got: want });
    }
  });

  it("P-G3-CONFIG-JUNK (3f049c2): non-numeric, zero or negative AGY_TIMEOUT is refused, not defaulted", () => {
    const rng = makeRng(SEED + 4);
    const pool = ["abc", "ten", "0", "-5", "-1", "1h", "NaN", "two"];
    for (let i = 0; i < 200; i++) {
      const raw = rng.pick(pool);
      const got = outcome(() => config.loadConfig({ AGY_TIMEOUT: raw }).defaultTimeoutSec);
      expect({ raw, got }).toEqual({ raw, got: { ok: false } });
    }
  });

  it("P-G3-CONFIG-OVERFLOW (6cbf208): plain decimal timeouts above 7 days are refused (Node timer overflow)", () => {
    const rng = makeRng(SEED + 3);
    for (let i = 0; i < 300; i++) {
      const n = rng.bool() ? rng.int(1, 604_800) : rng.int(604_801, 9_999_999_999);
      const raw = String(n);
      const want: Outcome = n <= 604_800 ? { ok: true, value: n } : { ok: false };
      const got = outcome(() => config.loadConfig({ AGY_TIMEOUT: raw }).defaultTimeoutSec);
      expect({ raw, got }).toEqual({ raw, got: want });
    }
  });

  it("P-G3-CONFIG-DEPTH (6cbf208): an unreadable AGY_DELEGATION_DEPTH fails closed instead of reading as 0", () => {
    const rng = makeRng(SEED + 2);
    for (let i = 0; i < 200; i++) {
      const raw = rng.pick(["", String(rng.int(0, 9)), "abc", "-1", "1.5", "1e1", " 2", "0x1"]);
      const want: Outcome =
        raw === ""
          ? { ok: true, value: 0 }
          : /^[0-9]+$/.test(raw)
            ? { ok: true, value: Number(raw) }
            : { ok: false };
      const got = outcome(() => config.delegationDepth({ AGY_DELEGATION_DEPTH: raw }));
      expect({ raw, got }).toEqual({ raw, got: want });
    }
  });
});
