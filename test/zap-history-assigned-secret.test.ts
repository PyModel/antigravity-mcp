// G4 P3 (9d61166 / D2): every generated `key <sep> value` secret assignment — bare, JSON
// double-quoted, single-quoted, hyphenated or prefixless keys, quoted or bare values — is
// redacted: the 8+ char value never survives redact(). Oracle: the planted value itself.
import { describe, expect, it } from "vitest";
import { redact } from "../src/egress.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

const KEYWORDS = [
  "SECRET",
  "TOKEN",
  "PASSWORD",
  "PASSWD",
  "APIKEY",
  "API_KEY",
  "API-KEY",
  "ACCESS_KEY",
  "ACCESS-KEY",
  "PRIVATE_KEY",
  "PRIVATE-KEY",
];
const PREFIXES = ["", "", "DB_", "my_", "client-", "AWS_"];
const SUFFIXES = ["", "", "_VALUE", "_1"];
const SEPS = ["=", ": ", ":", " = "];
const VALUE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789_-./+";
const CONTEXTS: [string, string][] = [
  ["", ""],
  ["export ", "\n"],
  ["{ ", " }"],
  ["config ", " end"],
  ["  ", ","],
];

function randCase(rng: ReturnType<typeof makeRng>, s: string): string {
  const mode = rng.int(0, 2);
  if (mode === 0) return s.toUpperCase();
  if (mode === 1) return s.toLowerCase();
  return [...s].map((c) => (rng.bool() ? c.toUpperCase() : c.toLowerCase())).join("");
}

describe(`G4 P3 ASSIGNED_SECRET grammar (seed 0x${G4_SEED.toString(16)})`, () => {
  it("never lets a planted 8+ char value through", () => {
    const rng = makeRng(G4_SEED + 3);
    for (let i = 0; i < 400; i++) {
      const key = randCase(rng, `${rng.pick(PREFIXES)}${rng.pick(KEYWORDS)}${rng.pick(SUFFIXES)}`);
      const len = rng.int(8, 32);
      let value = "Q";
      while (value.length < len) value += VALUE_CHARS[rng.int(0, VALUE_CHARS.length - 1)];
      const keyQuote = rng.pick(["", '"', "'"]);
      const valQuote = rng.pick(["", '"', "'"]);
      const [pre, post] = rng.pick(CONTEXTS);
      const text = `${pre}${keyQuote}${key}${keyQuote}${rng.pick(SEPS)}${valQuote}${value}${valQuote}${post}`;
      const out = redact(text).text;
      expect(
        out.includes(value),
        `case ${i}: ${JSON.stringify(text)} -> ${JSON.stringify(out)}`,
      ).toBe(false);
    }
  });
});
