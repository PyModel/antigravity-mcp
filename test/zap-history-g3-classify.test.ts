import { describe, expect, it } from "vitest";
import { classifyMessage } from "../src/failure.js";

/**
 * G3 prototype: classifyMessage precedence + noise rejection (seed 0x5a4150c4).
 * Oracle: an independent spec table. Each signal fragment carries the kind it
 * proves; noise fragments prove nothing. Precedence (first wins), as documented
 * in src/failure.ts at dcb4915:
 *   session_not_found > billing > invalid_model > quota > unauthenticated > network
 */
const SEED = 0x5a4150c4;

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

const ORDER = [
  "session_not_found",
  "billing",
  "invalid_model",
  "quota",
  "unauthenticated",
  "network",
] as const;
type Kind = (typeof ORDER)[number];

/** Lines that must never classify (6cbf208: stray 429/401/EOF). */
const NOISE = [
  "read 429 bytes from the response cache",
  "at handler (server/handler.go:401:3)",
  "SyntaxError: unexpected EOF while parsing JSON input",
  "processed 4290 tokens in 401ms",
  "status 200 OK",
  "plain progress line",
];

const SIGNALS: Record<string, [Kind, string][]> = {
  // 6cbf208 base vocabulary, present at every revision
  base: [
    ["quota", "E1208 RESOURCE_EXHAUSTED (code 429): model quota reached"],
    ["quota", "HTTP 429 Too Many Requests"],
    ["unauthenticated", "error: not logged in"],
    ["unauthenticated", "rpc error: status: 401"],
    ["network", "dial tcp 10.0.0.1:443: connection refused"],
    ["network", "read tcp 10.0.0.2:51234->1.2.3.4:443: EOF"],
    ["invalid_model", "invalid model selection: Gemini 9"],
  ],
  // 29f5b5c: agy 1.2.2's real auth error
  authFailed: [["unauthenticated", "Error: authentication failed"]],
  // df41d20: agy 1.5.17/1.5.20 kinds
  agy15: [
    ["billing", "Your organization's prepaid wallet is empty"],
    ["session_not_found", 'conversation "c0ffee-42" not found'],
  ],
  // 80044e7: agy 1.5.24-1.5.26 wording
  agy1526: [
    ["quota", "You have hit your 5-hour usage limit"],
    ["quota", "weekly limit reached"],
    ["billing", "prepaid AI credits are exhausted"],
    ["billing", "billing action required"],
  ],
};

function expected(kinds: Kind[]): Kind | undefined {
  for (const k of ORDER) if (kinds.includes(k)) return k;
  return undefined;
}

function runMix(
  seed: number,
  pools: [Kind, string][],
  noiseOnly = false,
  iterations = 400,
  noise = true,
) {
  const rng = makeRng(seed);
  for (let i = 0; i < iterations; i++) {
    const lines: string[] = [];
    const kinds: Kind[] = [];
    const n = noise ? rng.int(0, 4) : 0;
    for (let j = 0; j < n; j++) lines.push(rng.pick(NOISE));
    if (!noiseOnly) {
      const m = rng.int(1, 3);
      for (let j = 0; j < m; j++) {
        const [k, line] = rng.pick(pools);
        kinds.push(k);
        lines.splice(rng.int(0, lines.length), 0, line);
      }
    }
    const text = lines.join("\n");
    expect({ text, kind: classifyMessage(text) }).toEqual({ text, kind: expected(kinds) });
  }
}

describe("G3 failure classification", () => {
  it("P-G3-CLASSIFY-NOISE (6cbf208): bare 429/401 numbers and a parser EOF never classify", () => {
    runMix(SEED, [], true);
  });
  it("P-G3-CLASSIFY-BASE (6cbf208): base vocabulary obeys quota > auth > network precedence", () => {
    runMix(SEED + 1, SIGNALS.base!);
  });
  it("P-G3-CLASSIFY-AUTHFAILED (29f5b5c): 'authentication failed' is unauthenticated", () => {
    runMix(SEED + 2, [...SIGNALS.base!, ...SIGNALS.authFailed!]);
  });
  it("P-G3-CLASSIFY-AGY15 (df41d20): session_not_found and billing outrank quota", () => {
    runMix(SEED + 3, [...SIGNALS.base!, ...SIGNALS.authFailed!, ...SIGNALS.agy15!]);
  });
  // Isolated sub-domains (no noise lines), so each RED is attributable to one fix.
  it("P-G3-CLASSIFY-QUOTA-OVER-AUTH (6cbf208): a message with quota and auth words is quota", () => {
    runMix(
      SEED + 5,
      [
        ["quota", "RESOURCE_EXHAUSTED (code 429)"],
        ["unauthenticated", "PERMISSION_DENIED"],
        ["unauthenticated", "error: not logged in"],
      ],
      false,
      400,
      false,
    );
  });
  it("P-G3-CLASSIFY-QUOTA-OVER-NETWORK (3f049c2): a 429 that also mentions a connection reset is quota", () => {
    runMix(
      SEED + 8,
      [
        ["quota", "RESOURCE_EXHAUSTED (code 429)"],
        ["network", "read: connection reset by peer"],
        ["network", "dial tcp 10.0.0.1:443: connection refused"],
      ],
      false,
      400,
      false,
    );
  });
  it("P-G3-CLASSIFY-SESSION (df41d20): an unknown conversation is session_not_found", () => {
    runMix(
      SEED + 6,
      [
        ["session_not_found", 'conversation "c0ffee-42" not found'],
        ["quota", "RESOURCE_EXHAUSTED (code 429)"],
        ["network", "dial tcp 10.0.0.1:443: connection refused"],
      ],
      false,
      400,
      false,
    );
  });
  it("P-G3-CLASSIFY-5HOUR (80044e7): 5-hour/weekly usage limits are quota", () => {
    runMix(
      SEED + 7,
      [
        ["quota", "You have hit your 5-hour usage limit"],
        ["quota", "weekly limit reached"],
        ["network", "dial tcp 10.0.0.1:443: connection refused"],
      ],
      false,
      400,
      false,
    );
  });
  it("P-G3-CLASSIFY-AGY1526 (80044e7): 5-hour/weekly limits are quota, AI-credit wording is billing", () => {
    runMix(SEED + 4, [
      ...SIGNALS.base!,
      ...SIGNALS.authFailed!,
      ...SIGNALS.agy15!,
      ...SIGNALS.agy1526!,
    ]);
  });
});
