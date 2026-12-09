// G4 P6 (bbb49ba): buildStatusStructured output stays <= 48,000 UTF-8 bytes, still parses
// under AGY_STATUS_OUTPUT_SCHEMA, and keeps the pinned preference model whenever the input
// model list contained it. Oracle: Buffer.byteLength(JSON.stringify(out)) + the zod schema.
import { describe, expect, it } from "vitest";
import { AGY_STATUS_OUTPUT_SCHEMA } from "../src/live-runs.js";
import { buildStatusStructured } from "../src/status-view.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

const CAP = 48_000;
type Rng = ReturnType<typeof makeRng>;
const WIDE = ["é", "日本", "🙂", "a", "model-", "x"];
const str = (rng: Rng, min: number, max: number) => {
  let s = "";
  const n = rng.int(min, max);
  while (s.length < n) s += rng.pick(WIDE);
  return s;
};
const usage = (rng: Rng) => ({
  inputTokens: rng.int(0, 1e6),
  outputTokens: rng.int(0, 1e6),
  thinkingTokens: rng.int(0, 1e6),
  cacheReadTokens: rng.int(0, 1e6),
  totalTokens: rng.int(0, 4e6),
});

function makeInput(rng: Rng, maxActive: number) {
  const models = Array.from({ length: rng.int(0, 400) }, (_, i) => ({
    id: `m${i}-${str(rng, 4, 40)}`,
    name: str(rng, 4, 80),
    family: "f",
    version: [],
    ...(rng.bool() ? { effort: "high" } : {}),
  }));
  const prefModel = models.length && rng.bool() ? rng.pick(models).id : undefined;
  const now = 1_765_000_000_000;
  const recentRuns = Array.from({ length: rng.int(0, 50) }, (_, i) => ({
    runId: `run_${i}_${str(rng, 4, 20)}`,
    tool: "delegate",
    model: str(rng, 4, 60),
    mode: "plan" as const,
    warm: false,
    status: "error" as const,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    numTurns: 1,
    usage: usage(rng),
    usageKnown: true,
    deniedActions: 0,
    deniedNames: [],
    redactions: 0,
    attempts: Array.from({ length: rng.int(0, 6) }, () => str(rng, 10, 200)),
    error: str(rng, 0, 400),
  }));
  const activeRuns = Array.from({ length: rng.int(0, maxActive) }, (_, i) => ({
    runId: `run_a${i}`,
    tool: "delegate_many",
    mode: "plan" as const,
    warm: false,
    state: "queued" as const,
    startedAt: now,
    updatedAt: now,
    stepIndex: 0,
    stepType: "",
    tokens: 0,
    preview: str(rng, 0, 200),
    fanout: {
      total: 4,
      completed: 0,
      legs: Array.from({ length: 4 }, (_, j) => ({
        label: `leg${j}`,
        model: str(rng, 4, 60),
        state: "error" as const,
        stepIndex: 0,
        stepType: "",
        tokens: 0,
        error: str(rng, 0, 120),
      })),
    },
  }));
  const status = {
    agyVersion: "1.5.26",
    missingFlags: [],
    preference: prefModel ? { model: prefModel } : null,
    askModel: false,
    inFlight: 0,
    queued: activeRuns.length,
    depth: 0,
    spent: 0,
    budget: undefined,
    bridgeSpend: Array.from({ length: rng.int(0, 6) }, (_, i) => ({
      pid: 1000 + i,
      self: i === 0,
      runs: rng.int(0, 500),
      unknownRuns: rng.int(0, 5),
      tokens: rng.int(0, 1e9),
    })),
    usage: Array.from({ length: rng.int(0, 120) }, () => ({
      model: str(rng, 4, 80),
      runs: 1,
      unknownRuns: 0,
      ...usage(rng),
    })),
    warm: { resident: 0, keys: Array.from({ length: rng.int(0, 60) }, () => str(rng, 8, 80)) },
    readOnly: { policy: "auto", enforced: true, mode: "workspace" },
    cooldowns: Array.from({ length: rng.int(0, 60) }, () => ({
      model: str(rng, 4, 80),
      secondsLeft: 5,
    })),
  };
  return {
    prefModel,
    input: {
      detail: "full" as const,
      version: "2.2.0",
      protocolLabel: "2026-07-28",
      status: status as never,
      activeRuns,
      recentRuns,
      quota: null,
      routes: Array.from({ length: rng.int(0, 12) }, () => ({
        tool: "delegate",
        models: Array.from({ length: 6 }, () => str(rng, 4, 60)),
      })),
      models: models as never,
      agents: Array.from({ length: rng.int(0, 80) }, () => str(rng, 4, 80)),
      updateLine: str(rng, 0, 300),
      skillsLine: str(rng, 0, 300),
      now,
    },
  };
}

function check(rng: Rng, trials: number, maxActive: number, tag: string) {
  for (let t = 0; t < trials; t++) {
    const { input, prefModel } = makeInput(rng, maxActive);
    const out = buildStatusStructured(input);
    const bytes = Buffer.byteLength(JSON.stringify(out), "utf8");
    expect(
      bytes,
      `${tag} trial ${t}: ${bytes} bytes > ${CAP} (activeRuns=${input.activeRuns.length}, models=${(input.models as unknown[]).length})`,
    ).toBeLessThanOrEqual(CAP);
    expect(AGY_STATUS_OUTPUT_SCHEMA.safeParse(out).success, `${tag} trial ${t}: schema`).toBe(true);
    if (prefModel && out.models && out.models.length > 0) {
      expect(
        out.models.some((m) => m.id === prefModel),
        `${tag} trial ${t}: preference model dropped`,
      ).toBe(true);
    }
  }
}

describe(`G4 P6 status payload byte cap (seed 0x${G4_SEED.toString(16)})`, () => {
  it("historical: bounded activeRuns (<= 4), wide everything else", () => {
    check(makeRng(G4_SEED + 6), 60, 4, "hist");
  });
  it("HEAD probe: many queued fan-out activeRuns (<= 120)", () => {
    check(makeRng(G4_SEED + 66), 40, 120, "probe");
  });
});
