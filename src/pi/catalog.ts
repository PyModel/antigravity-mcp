import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { redact } from "../egress.js";
import { EFFORTS, isEffort, type Effort } from "../models.js";
import { PiError } from "./errors.js";

type Row = Record<string, unknown>;
function row(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(row) : [];
}

function option(response: unknown, id: string): Row | undefined {
  const matches = rows(row(response) && response.configOptions).filter((item) => item.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

function choices(option: Row | undefined): Map<string, unknown> {
  const result = new Map<string, unknown>();
  for (const entry of rows(option?.options)) {
    for (const item of Array.isArray(entry.options) ? rows(entry.options) : [entry]) {
      if (typeof item.value === "string") result.set(item.value, item.name);
    }
  }
  return result;
}

function displayName(name: unknown, id: string): string {
  if (
    typeof name !== "string" ||
    name.length > 160 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
    redact(name).count
  ) {
    return id;
  }
  return name.trim() || id;
}

function families(session: unknown) {
  const result = new Map<string, { name: string; levels: Effort[] }>();
  if (!row(session) || !row(session.models)) return result;
  const variants = new Set(rows(session.models.availableModels).map((item) => item.modelId));
  const models = choices(option(session, "model"));
  for (const [id, name] of models) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || redact(id).count) continue;
    // A literal model choice owns its full ID, including any effort-like suffix.
    const levels = EFFORTS.filter((level) => {
      const variant = id + "-" + level;
      return variants.has(variant) && !models.has(variant);
    });
    if (levels.length || variants.has(id)) result.set(id, { name: displayName(name, id), levels });
  }
  return result;
}

export function catalog(session: unknown): Model<Api>[] {
  return Array.from(families(session), ([id, { name, levels }]) => {
    // Pi treats missing keys as provider defaults. Only null disables a level.
    const thinkingLevelMap: ThinkingLevelMap = {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    };
    for (const level of levels) thinkingLevelMap[level] = level;
    return {
      id,
      name,
      api: "antigravity",
      provider: "antigravity",
      baseUrl: "agy://local",
      input: ["text"],
      reasoning: levels.length > 0,
      thinkingLevelMap,
      // Pi requires planning bounds and rates. ACP reports neither here.
      contextWindow: 32_768,
      maxTokens: 8_192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
  });
}

export async function select(
  session: unknown,
  modelId: string,
  reasoning: string | undefined,
  set: (configId: string, value: string) => Promise<unknown>,
): Promise<void> {
  const family = families(session).get(modelId);
  if (!family) throw new PiError("Antigravity did not offer the requested model in this session.");
  const { levels } = family;
  const adjustable = levels.length > 0;
  const supports = (value: unknown): value is Effort => isEffort(value) && levels.includes(value);
  const requested = !adjustable && reasoning === "off" ? undefined : reasoning;
  if (requested !== undefined && !supports(requested)) {
    throw new PiError("Antigravity did not offer the requested reasoning level for this model.");
  }

  async function apply(id: string, value: string) {
    let response: unknown;
    try {
      response = await set(id, value);
    } catch (error) {
      if (error instanceof PiError) throw error;
      throw new PiError("Could not configure the Antigravity session.");
    }
    // Each reply replaces the full config. An effort write can change the model.
    if (option(response, "model")?.currentValue !== modelId) {
      throw new PiError("Antigravity did not confirm the selected model.");
    }
    return response;
  }

  const active =
    option(session, "model")?.currentValue === modelId ? session : await apply("model", modelId);
  if (!adjustable) return;
  const thought = option(active, "thought_level");
  const level = requested ?? thought?.currentValue;
  if (!supports(level) || !choices(thought).has(level)) {
    throw new PiError("Antigravity did not offer a matching reasoning level in this session.");
  }
  if (thought?.currentValue === level) return;
  const updated = await apply("thought_level", level);
  if (option(updated, "thought_level")?.currentValue !== level) {
    throw new PiError("Antigravity did not confirm the selected reasoning level.");
  }
}
