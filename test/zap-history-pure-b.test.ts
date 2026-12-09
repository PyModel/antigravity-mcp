// G4 P9  (910f24e / B2): canSafelyRepeat equals an independent spec truth table.
// G4 P10 (910f24e / B15): parseResetDuration is case-insensitive and equals d*86400+h*3600+m*60+s.
// G4 P11 (910f24e / B15): resolveEntry is invariant under trailing ".0" in the selector version,
//        and a versioned selector never resolves to an unversioned model.
// All three functions exist at a8d5b67 (pre-fix) and dcb4915.
import { describe, expect, it } from "vitest";
import { canSafelyRepeat } from "../src/delegation-types.js";
import { parseResetDuration } from "../src/quota.js";
import { resolveEntry } from "../src/models.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

describe(`G4 pure lane-B properties (seed 0x${G4_SEED.toString(16)})`, () => {
  it("P9: canSafelyRepeat matches the spec truth table", () => {
    // Spec (910f24e commit body + docstring): never repeat when the tree moved; a zero-turn
    // failure with KNOWN usage is always safe; otherwise only a read-only plan with no partial
    // output whose tree is verified unchanged (treeMoved === false) or enforced-confined.
    const spec = (
      e: {
        numTurns?: number;
        partialOutput?: string;
        usageKnown?: boolean;
        usage?: { totalTokens: number };
      },
      ro: boolean,
      moved: boolean | undefined,
      confined: boolean,
    ) => {
      if (moved === true) return false;
      const zeroTurn =
        e.numTurns === 0 &&
        !e.partialOutput &&
        e.usageKnown !== false &&
        (e.usage === undefined || e.usage.totalTokens === 0);
      if (zeroTurn) return true;
      if (!ro) return false;
      if (moved !== false && !confined) return false;
      return !e.partialOutput;
    };
    for (const numTurns of [undefined, 0, 1, 3])
      for (const partialOutput of [undefined, "", "partial"])
        for (const usageKnown of [undefined, true, false])
          for (const usage of [undefined, { totalTokens: 0 }, { totalTokens: 7 }])
            for (const ro of [false, true])
              for (const moved of [undefined, false, true])
                for (const confined of [false, true]) {
                  const e = { numTurns, partialOutput, usageKnown, usage } as never;
                  const got = (canSafelyRepeat as (...a: unknown[]) => boolean)(
                    e,
                    ro,
                    moved,
                    confined,
                  );
                  expect(
                    got,
                    `err=${JSON.stringify({ numTurns, partialOutput, usageKnown, usage })} ro=${ro} moved=${moved} confined=${confined}`,
                  ).toBe(spec(e, ro, moved, confined));
                }
  });

  it("P10: parseResetDuration is case-insensitive and arithmetically exact", () => {
    const rng = makeRng(G4_SEED + 10);
    for (let t = 0; t < 300; t++) {
      const d = rng.bool() ? rng.int(0, 9) : undefined;
      const h = rng.bool() ? rng.int(0, 23) : undefined;
      const m = rng.bool() ? rng.int(0, 59) : undefined;
      const s =
        rng.bool() || (d === undefined && h === undefined && m === undefined)
          ? rng.int(0, 59)
          : undefined;
      const sp = () => rng.pick(["", " "]);
      const up = (u: string) => (rng.bool() ? u.toUpperCase() : u);
      const text = [
        d !== undefined ? `${d}${up("d")}` : "",
        h !== undefined ? `${h}${up("h")}` : "",
        m !== undefined ? `${m}${up("m")}` : "",
        s !== undefined ? `${s}${up("s")}` : "",
      ]
        .filter(Boolean)
        .join(sp());
      const want = (d ?? 0) * 86400 + (h ?? 0) * 3600 + (m ?? 0) * 60 + (s ?? 0);
      expect(parseResetDuration(text), `trial ${t}: ${JSON.stringify(text)}`).toBe(want);
    }
  });

  it("P11: resolveEntry ignores trailing .0 and never maps @N to an unversioned model", () => {
    const rng = makeRng(G4_SEED + 11);
    for (let t = 0; t < 200; t++) {
      const fam = rng.pick(["gemini-neon", "claude-opus", "gpt"]);
      const efforts = [undefined, "low", "medium", "high"];
      const avail = Array.from({ length: rng.int(1, 6) }, (_, i) => {
        const version = rng.pick([[], [4], [4, 0], [4, 1], [5], [3, 5]]);
        const effort = rng.pick(efforts);
        return {
          id: `${fam}-${version.join("-") || "x"}-${effort ?? "fixed"}-${i}`,
          name: `N${i}`,
          family: fam,
          version,
          ...(effort ? { effort } : {}),
        };
      });
      const v = rng.pick([[4], [4, 1], [5], [3, 5], [0]]);
      const eff = rng.pick(["", "-high", "-low"]);
      const base = resolveEntry(`${fam}@${v.join(".")}${eff}`, avail as never);
      const padded = resolveEntry(`${fam}@${[...v, 0].join(".")}${eff}`, avail as never);
      expect(
        padded,
        `trial ${t}: ${fam}@${v.join(".")}${eff} vs +.0 over ${JSON.stringify(avail.map((a) => [a.id, a.version]))}`,
      ).toBe(base);
      for (const r of [base, padded]) {
        if (r)
          expect(
            avail.find((a) => a.id === r)!.version.length,
            `trial ${t}: @${v.join(".")} resolved to unversioned ${r}`,
          ).toBeGreaterThan(0);
      }
    }
  });
});
