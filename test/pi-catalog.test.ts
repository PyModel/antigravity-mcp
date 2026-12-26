import { describe, expect, it, vi } from "vitest";
import { catalog, select } from "../src/pi/catalog.js";
import { PiError } from "../src/pi/errors.js";

const adjustable = "gemini-4-neon";
const fixed = "gpt-oss-120b-medium";

function config(model = adjustable, level = "high", levels = ["low", "high"]) {
  return {
    configOptions: [
      {
        id: "model",
        currentValue: model,
        options: [
          { value: adjustable, name: "Gemini 4 Neon" },
          { value: fixed, name: "GPT-OSS 120B (Medium)" },
        ],
      },
      {
        id: "thought_level",
        currentValue: level,
        options: levels.map((value) => ({ value })),
      },
    ],
  };
}

function inventory(model = adjustable, level = "high", levels?: string[]) {
  return {
    ...config(model, level, levels),
    models: {
      availableModels: ["gemini-4-neon-high", "gemini-4-neon-low", fixed].map((modelId) => ({
        modelId,
      })),
    },
  };
}

describe("Pi ACP catalog", () => {
  it("groups advertised efforts, preserves literal model options and disables Pi defaults for unsupported levels", () => {
    const rows = catalog(inventory());
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: adjustable,
      name: "Gemini 4 Neon",
      provider: "antigravity",
      api: "antigravity",
      input: ["text"],
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
      },
    });
    expect(rows[1]).toMatchObject({ id: fixed, name: "GPT-OSS 120B (Medium)", reasoning: false });
  });

  it("intersects this session's selectable families and variants without reusing old inventory", () => {
    const session = inventory();
    expect(catalog(session)).toHaveLength(2);
    session.models.availableModels = [
      { modelId: "new-family-max" },
      { modelId: "new-family-max" },
      { modelId: "other-high" },
    ];
    session.configOptions[0].options.push({ value: "new-family", name: "New Family" });
    expect(catalog(session)).toMatchObject([
      { id: "new-family", thinkingLevelMap: { max: "max", high: null } },
    ]);
    expect(catalog({ models: session.models })).toEqual([]);
    expect(catalog(config())).toEqual([]);
    expect(catalog(null)).toEqual([]);
    session.configOptions.push(session.configOptions[0]);
    expect(catalog(session)).toEqual([]);
  });

  it("reserves literal choices even when the base family is also selectable", () => {
    const options = [{ value: "example" }, { value: "example-medium" }];
    const rows = catalog({
      models: { availableModels: [{ modelId: "example-low" }, { modelId: "example-medium" }] },
      configOptions: [{ id: "model", options: [{ group: "available", options }] }],
    });
    expect(rows).toMatchObject([
      { id: "example", thinkingLevelMap: { low: "low", medium: null } },
      { id: "example-medium", reasoning: false },
    ]);
  });

  it("keeps malformed identifiers, terminal controls and credential-shaped names out of the picker", () => {
    const fakeToken = "ghp_" + "z".repeat(36);
    const ids = ["safe", "other", "bad\nname", "../local", fakeToken];
    const result = catalog({
      models: { availableModels: [null, ...ids.map((modelId) => ({ modelId }))] },
      configOptions: [
        {
          id: "model",
          options: ids.map((value) => ({
            value,
            name: value === "safe" ? "title\x1b[0m" : fakeToken,
          })),
        },
      ],
    });
    expect(result.map(({ id, name }) => [id, name])).toEqual([
      ["safe", "safe"],
      ["other", "other"],
    ]);
  });
});

describe("Pi ACP selection", () => {
  it("uses a verified current level for an omitted request and avoids redundant writes", async () => {
    const set = vi.fn();
    await select(inventory(), adjustable, undefined, set);
    await select(inventory(), adjustable, "high", set);
    await select(inventory(fixed), fixed, undefined, set);
    await select(inventory(fixed), fixed, "off", set);
    expect(set).not.toHaveBeenCalled();
  });

  it("checks the new family's levels after a switch and verifies both values after the final change", async () => {
    const set = vi
      .fn()
      .mockResolvedValueOnce(config())
      .mockResolvedValueOnce(config(adjustable, "low"));
    await select(inventory(fixed, "medium", ["medium"]), adjustable, "low", set);
    expect(set.mock.calls).toEqual([
      ["model", adjustable],
      ["thought_level", "low"],
    ]);
  });

  it("only sets the model when switching to a literal variant", async () => {
    const set = vi
      .fn()
      .mockResolvedValue({ configOptions: [{ id: "model", currentValue: fixed }] });
    await select(inventory(), fixed, undefined, set);
    expect(set.mock.calls).toEqual([["model", fixed]]);
  });

  it.each([
    ["unknown", "high"],
    ["gemini-4-neon-high", "high"],
    [fixed, "medium"],
    [adjustable, "medium"],
    [adjustable, "minimal"],
    [adjustable, "off"],
  ])("refuses unadvertised selection %s / %s before any write", async (id, level) => {
    const set = vi.fn();
    await expect(select(inventory(), id, level, set)).rejects.toThrow(PiError);
    expect(set).not.toHaveBeenCalled();
  });

  it("refuses an unverified default or a level absent from the active config", async () => {
    const set = vi.fn();
    await expect(
      select(inventory(adjustable, "medium"), adjustable, undefined, set),
    ).rejects.toThrow(PiError);
    await expect(
      select(inventory(adjustable, "high", ["high"]), adjustable, "low", set),
    ).rejects.toThrow(PiError);
    expect(set).not.toHaveBeenCalled();
  });

  it("stops immediately if the model write did not take", async () => {
    const set = vi.fn().mockResolvedValue(config(fixed));
    await expect(select(inventory(fixed), adjustable, "low", set)).rejects.toThrow(PiError);
    expect(set.mock.calls).toEqual([["model", adjustable]]);
  });

  it("rejects a requested level that disappears when switching families", async () => {
    const set = vi.fn().mockResolvedValue(config(adjustable, "high", ["high"]));
    await expect(select(inventory(fixed), adjustable, "low", set)).rejects.toThrow(PiError);
    expect(set.mock.calls).toEqual([["model", adjustable]]);
  });

  it.each([
    config(fixed, "low"),
    config(adjustable, "high"),
    { configOptions: [{ id: "thought_level", currentValue: "low" }] },
    { configOptions: [{ id: "model", currentValue: adjustable }] },
    {
      configOptions: [
        ...config(adjustable, "low").configOptions,
        { id: "model", currentValue: fixed },
      ],
    },
    {},
  ])("requires both exact settings in one final response %#", async (readback) => {
    const set = vi.fn().mockResolvedValue(readback);
    await expect(select(inventory(), adjustable, "low", set)).rejects.toThrow(PiError);
    expect(set.mock.calls).toEqual([["thought_level", "low"]]);
  });

  it("keeps raw input and ACP errors out of diagnostics", async () => {
    const set = vi.fn().mockRejectedValue(new Error("sensitive diagnostic"));
    for (const id of ["sensitive diagnostic", adjustable]) {
      const error = await select(inventory(), id, "low", set).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PiError);
      expect(String(error)).not.toContain("sensitive diagnostic");
    }
  });
});
