// Unit tests for the mod's model and effort badge (hooks/ui/model-badge.js).
import { describe, expect, it } from "vitest";
import {
  legModel,
  legSummary,
  modelBadge,
  parseModelId,
  spokenBadge,
} from "../hooks/ui/model-badge.js";
import { buildTasks } from "../hooks/store.js";

describe("parseModelId", () => {
  it.each([
    ["gemini-4-neon-xhigh", "Neon", "XHigh"],
    ["gemini-4-neon-high", "Neon", "High"],
    ["gemini-3-flash", "Flash", ""],
    ["claude-sonnet-4-5-thinking", "Sonnet", "Thinking"],
    ["custom", "Custom", ""],
    ["", "", ""],
  ])("%s → %s %s", (id, family, effort) => {
    expect(parseModelId(id)).toEqual({ family, effort });
  });
});

describe("modelBadge", () => {
  it("prefers the model that ran over the planned and requested ones", () => {
    const badge = modelBadge({
      actualModel: "gemini-4-flash-high",
      model: "gemini-4-neon-high",
      requestedModel: "gemini-4-neon-high",
      failover: "gemini-4-neon-high quota",
    });
    expect(badge).toMatchObject({ short: "Flash High", basis: "actual" });
    expect(badge?.failover).toBe("Neon High → Flash High");
  });

  it("does not call a resolved selector a failover without attempt evidence", () => {
    const resolved = modelBadge({
      actualModel: "gemini-4-neon-xhigh",
      requestedModel: "gemini-neon@latest-xhigh",
    });
    expect(resolved?.failover).toBeUndefined();
    const noRequest = modelBadge({ actualModel: "gemini-4-flash-high", failedOver: true });
    expect(noRequest?.failover).toBe("→ Flash High");
    expect(spokenBadge(noRequest)).toBe("model gemini-4-flash-high, effort High, ran, failed over");
  });

  it("marks a model nothing has run on yet as planned", () => {
    expect(modelBadge({ model: "gemini-4-neon-xhigh" })).toMatchObject({
      short: "Neon XHigh",
      effort: "XHigh",
      basis: "planned",
    });
    expect(modelBadge({ requestedModel: "gemini-4-neon-low" })?.basis).toBe("requested");
  });

  it("adds a stated effort when the ID has none, and reports a disagreement", () => {
    expect(modelBadge({ model: "gemini-3-flash", effort: "high" })?.short).toBe("Flash High");
    const conflicted = modelBadge({ model: "gemini-4-neon-xhigh", effort: "high" });
    expect(conflicted?.short).toBe("Neon XHigh");
    expect(conflicted?.conflict).toBe("requested High, ran XHigh");
  });

  it("uses the listed display name for the full label", () => {
    const inventory = [{ id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" }];
    expect(modelBadge({ model: "gemini-4-neon-xhigh" }, inventory)?.full).toBe(
      "Gemini 4 Neon (XHigh)",
    );
    expect(modelBadge({ model: "gemini-4-neon-xhigh" }, "not a list")?.full).toBe(
      "gemini-4-neon-xhigh",
    );
  });

  it("says nothing when no model is reported", () => {
    expect(modelBadge({})).toBeNull();
    expect(modelBadge(null)).toBeNull();
    expect(modelBadge({ model: 42 })).toBeNull();
  });

  it("neutralizes hostile model text", () => {
    const badge = modelBadge({ model: `\u001b[31mgemini-4-‮neon${"x".repeat(500)}` });
    expect(badge?.full).not.toMatch(/\u001b|‮/);
    expect(badge!.full.length).toBeLessThanOrEqual(80);
  });
});

describe("fan-out legs", () => {
  const legs = (models: (string | undefined)[]) => ({
    fanout: {
      done: 0,
      total: models.length,
      legs: models.map((model, i) => ({ label: `task ${i + 1}`, status: "running", model })),
    },
  });

  it("names one shared model with a count, or counts distinct models", () => {
    expect(
      legSummary(legs(["gemini-4-neon-xhigh", "gemini-4-neon-xhigh", "gemini-4-neon-xhigh"]))?.text,
    ).toBe("3× Neon XHigh");
    expect(legSummary(legs(["gemini-4-neon-high", "claude-opus-4"]))).toMatchObject({
      mixed: true,
      text: "2 models",
    });
    expect(legSummary(legs([undefined, undefined]))).toBeNull();
    expect(legModel({ model: "gemini-4-neon-xhigh" })).toBe("Neon XHigh");
  });

  it("gives a parent without its own model the legs' summary", () => {
    expect(modelBadge(legs(["gemini-4-neon-xhigh", "gemini-4-neon-xhigh"]))?.short).toBe(
      "2× Neon XHigh",
    );
  });
});

describe("spokenBadge", () => {
  it("speaks words, never glyphs", () => {
    const text = spokenBadge(
      modelBadge({
        actualModel: "gemini-4-flash",
        requestedModel: "gemini-4-neon-high",
        failedOver: true,
      }),
    );
    expect(text).toBe("model gemini-4-flash, ran, failed over from Neon High");
    expect(text).not.toMatch(/[→×]/);
    expect(spokenBadge(null)).toBe("");
  });
});

describe("store keeps leg models", () => {
  it("keeps each live leg's model and step", () => {
    const tasks = buildTasks({
      snapshot: {
        activeRuns: [
          {
            runId: "run_a_11111111",
            tool: "delegate_many",
            state: "running",
            startedAt: 1,
            fanout: {
              total: 2,
              completed: 0,
              legs: [
                { label: "task 1", state: "running", model: "gemini-4-neon-xhigh", stepIndex: 4 },
                { label: "task 2", state: "queued", model: "gemini-4-neon-xhigh" },
              ],
            },
          },
        ],
        recentRuns: [],
      },
      activeCalls: {},
      completedCalls: {},
    });
    const legsKept = tasks.active[0]?.fanout?.legs;
    expect(legsKept).toEqual([
      { label: "task 1", status: "running", model: "gemini-4-neon-xhigh", stepIndex: 4 },
      { label: "task 2", status: "queued", model: "gemini-4-neon-xhigh" },
    ]);
  });

  it("keeps each finished leg's model", () => {
    const tasks = buildTasks({
      snapshot: {
        activeRuns: [],
        recentRuns: [
          {
            runId: "run_b_22222222",
            tool: "delegate_many",
            state: "completed",
            startedAt: 1,
            finishedAt: 2,
            fanout: {
              total: 1,
              answered: 1,
              legs: [{ label: "task 1", status: "ok", model: "gemini-4-neon-high" }],
            },
          },
        ],
      },
      activeCalls: {},
      completedCalls: {},
    });
    expect(tasks.finished[0]?.fanout?.legs?.[0]?.model).toBe("gemini-4-neon-high");
  });
});

describe("store keeps failover evidence", () => {
  it("carries a call's failover header to the badge without a terminal record", () => {
    const tasks = buildTasks({
      snapshot: { activeRuns: [], recentRuns: [] },
      activeCalls: {},
      completedCalls: {
        "tu-1": {
          toolUseId: "tu-1",
          tool: "delegate",
          outcome: "answered",
          runState: "completed",
          startedAt: 9_000,
          finishedAt: 9_500,
          durationMs: 500,
          requestedModel: "gemini-4-neon-high",
          model: "gemini-4-flash-high",
          failover: "gemini-4-neon-high quota",
        },
      },
    });
    const task = tasks.finished[0];
    expect(task?.failedOver).toBe(true);
    expect(modelBadge(task)?.failover).toBe("Neon High → Flash High");
  });
});
