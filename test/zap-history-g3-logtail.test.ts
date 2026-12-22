import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LogTail } from "../src/logtail.js";

/**
 * G3 prototype properties for src/logtail.ts (seed 0x5a4150c6).
 * Oracle: the bytes written, decoded once as a whole (round-trip).
 */
const SEED = 0x5a4150c6;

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

const dir = mkdtempSync(path.join(tmpdir(), "g3-logtail-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ATOMS = ["a", "429", " ", "é", "中", "😀", "\n", "RESOURCE_EXHAUSTED", "ß", " "];

describe("G3 LogTail", () => {
  it("P-G3-LOGTAIL-UTF8 (3f049c2): reads at arbitrary byte boundaries reassemble the exact text", async () => {
    const rng = makeRng(SEED);
    const rounds = Array.from({ length: 80 }, () => {
      const text = Array.from({ length: rng.int(1, 60) }, () => rng.pick(ATOMS)).join("");
      const bytes = Buffer.byteLength(text, "utf8");
      const cuts: number[] = [];
      for (let at = 0; at < bytes; cuts.push(at)) at += rng.int(1, Math.min(7, bytes - at));
      return { text, cuts };
    });
    // Side by side: thousands of small reads one after another are slow on a busy machine.
    await Promise.all(
      rounds.map(async ({ text, cuts }, round) => {
        const bytes = Buffer.from(text, "utf8");
        const file = path.join(dir, `utf8-${round}.log`);
        writeFileSync(file, "");
        const tail = new LogTail(file);
        let got = "";
        let from = 0;
        for (const cut of cuts) {
          appendFileSync(file, bytes.subarray(from, cut));
          from = cut;
          got += await tail.read();
        }
        got += await tail.flush();
        expect({ round, cuts, got }).toEqual({ round, cuts, got: text });
      }),
    );
  }, 15_000);

  it("P-G3-LOGTAIL-SERIAL (4529ab6): an overlapping read and flush return every byte exactly once", async () => {
    const rng = makeRng(SEED + 1);
    for (let round = 0; round < 80; round++) {
      const lines = Array.from({ length: rng.int(1, 12) }, (_, i) => `line-${round}-${i}`);
      const text = lines.join("\n") + (rng.bool() ? "\n" : "");
      const file = path.join(dir, `serial-${round}.log`);
      writeFileSync(file, text);
      const tail = new LogTail(file);
      const [a, b] = await Promise.all([tail.read(), tail.flush()]);
      expect({ round, got: a + b }).toEqual({ round, got: text });
    }
  });
});
