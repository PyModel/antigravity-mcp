// Zap G1 prototype: fbcaed9 "dedupe concurrent listing fetches".
// Property H-G1-01: for any burst of N>=2 concurrent first callers of
// ModelRegistry.available(), the listing is fetched exactly once per uncached
// round (0 once a success is cached), and every caller in a round sees the
// same result. Failure modelled as a rejection only (identical oracle on both
// revisions). Deterministic: fetches are manually released deferreds.
import { describe, it, expect } from "vitest";
import { ModelRegistry } from "../src/models.js";

const ZAP_SEED = 0x5a415021;
function makeRng(seed = ZAP_SEED) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    bool: () => next() < 0.5,
  };
}

// Verbatim copy of test/support.ts LISTING at dcb4915 (support.ts is in flight).
const LISTING =
  "Fetching available models...\n" +
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)\n" +
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n" +
  "gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n" +
  "gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)\n" +
  "gemini-3.1-pro-high\tGemini 3.1 Pro (High)\n" +
  "gemini-3.1-pro-low\tGemini 3.1 Pro (Low)\n" +
  "claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)\n";

interface Deferred {
  resolve(v: string): void;
  reject(e: Error): void;
}

describe("zap-proto G1: ModelRegistry concurrent first-call dedupe (fbcaed9)", () => {
  it("H-G1-01: one fetch per uncached concurrent burst; all callers agree", async () => {
    const rng = makeRng(ZAP_SEED);
    for (let trial = 0; trial < 150; trial++) {
      const pending: Deferred[] = [];
      let calls = 0;
      const reg = new ModelRegistry(() => {
        calls++;
        return new Promise<string>((resolve, reject) => pending.push({ resolve, reject }));
      });
      let cached = false;
      const rounds = rng.int(1, 5);
      for (let round = 0; round < rounds; round++) {
        const n = rng.int(2, 16);
        const succeed = rng.bool();
        const before = calls;
        const startIdx = pending.length;
        const results = Array.from({ length: n }, () => reg.available());
        const fetched = calls - before;
        const ctx = `seed=${ZAP_SEED.toString(16)} trial=${trial} round=${round} n=${n} cached=${cached}`;
        expect(fetched, `fetch count ${ctx}`).toBe(cached ? 0 : 1);
        for (const d of pending.slice(startIdx)) {
          if (succeed) d.resolve(LISTING);
          else d.reject(new Error("transient agy models failure"));
        }
        const settled = await Promise.all(results);
        for (const r of settled) expect(r, `caller agreement ${ctx}`).toEqual(settled[0]);
        if (cached || succeed) {
          expect(settled[0], `success visible ${ctx}`).not.toBeNull();
          cached = true;
        } else {
          expect(settled[0], `failure is null ${ctx}`).toBeNull();
        }
      }
    }
  });
});
