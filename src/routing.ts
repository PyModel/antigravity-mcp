import { InvalidRequestError } from "./failure.js";
import {
  isEffort,
  resolveEntry,
  type Effort,
  type ModelInfo,
  type ModelRegistry,
} from "./models.js";
import type { Config } from "./config.js";
import type { ModelPreference } from "./preferences.js";

/**
 * Automatic model selection policies, ordered Gemini 4 first with legacy Gemini 3
 * fallbacks so every tool works out of the box on both current (agy >= 1.5.20)
 * and older CLI inventories.
 */
export const DEFAULT_MODEL_CANDIDATES = [
  "gemini-neon@latest-medium",
  "gemini-hydrogen@latest-high",
  "gemini-flash@latest-high",
  "gemini-neon@latest-high",
  "gemini-pro@latest-low",
] as const;

export const FAST_CHAIN: string[] = [
  "gemini-hydrogen@latest-high",
  "gemini-neon@latest-medium",
  "gemini-flash@latest-high",
  "gemini-neon@latest-high",
  "gemini-pro@latest-low",
];

export const SEARCH_CHAIN: string[] = [
  "gemini-hydrogen@latest-high",
  "gemini-neon@latest-medium",
  "gemini-flash@latest-high",
  "gemini-flash@latest-medium",
  "gemini-neon@latest-high",
];

export const ADVERSARIAL_CHAIN: string[] = [
  "gemini-neon@latest-high",
  "gemini-carbon@latest-high",
  "gemini-hydrogen@latest-high",
  "gemini-flash@latest-high",
  "gemini-pro@latest-high",
  "claude-opus@latest-high",
  "claude-opus@latest",
];

export interface CouncilSlot {
  readonly label: string;
  readonly selectors: readonly string[];
}

/**
 * Default multi-family council: two distinct Gemini families plus a Claude family.
 * Each slot resolves to the first selector offered by the live `agy models` listing,
 * supporting both Gemini 4 (Neon / Carbon / Claude 5.5) and legacy Gemini 3
 * (Flash / Pro / Opus 4.6) inventories without duplicates.
 */
export const COUNCIL_SLOTS: readonly CouncilSlot[] = [
  {
    label: "gemini-primary",
    selectors: ["gemini-neon@latest-high", "gemini-flash@latest-high"],
  },
  {
    label: "gemini-secondary",
    selectors: [
      "gemini-carbon@latest-high",
      "gemini-hydrogen@latest-high",
      "gemini-pro@latest-high",
    ],
  },
  {
    label: "claude",
    selectors: [
      "claude-opus@latest-high",
      "claude-opus@latest",
      "claude-sonnet@latest-high",
      "claude-sonnet@latest",
    ],
  },
];

export const COUNCIL_CHAIN: string[] = COUNCIL_SLOTS.flatMap((slot) => [...slot.selectors]);

/** One model to try, already reconciled with the effort agy will accept for it. */
export interface Candidate {
  /** Undefined lets agy choose: a continued conversation, or an unreadable listing. */
  model?: string;
  effort?: Effort;
}

export interface Route {
  candidates: Candidate[];
  note?: string;
}

export interface FanoutLeg {
  model?: string;
  /** Preference-ordered selectors for one automatic council slot. */
  selectors?: readonly string[];
  prompt?: string;
  label: string;
  automatic?: boolean;
}

export interface RouteRequest {
  conversationId?: string;
  model?: string;
  effort?: Effort;
  chain?: string[];
}

/** Resolve a fixed variant or an intentional family/effort selection exactly once. */
export async function resolveSelection(
  entry: string,
  effort: Effort | undefined,
  available: ModelInfo[],
  models: ModelRegistry,
): Promise<Candidate> {
  const id = resolveEntry(entry, available);
  if (!id) {
    throw new InvalidRequestError(
      `Model "${entry}" is not available. Run agy models and select a listed model ID.`,
    );
  }
  const fixed = available.find((m) => m.id === entry || m.name === entry);
  if (fixed && effort && fixed.effort !== effort) {
    throw new InvalidRequestError(
      `Model "${entry}" fixes the ${fixed.effort ?? "untiered"} variant; effort "${effort}" ` +
        `conflicts with that selection. Select the desired listed ID or use a family selector.`,
    );
  }
  return (await models.forEffort(id, effort)) ?? { model: id };
}

/**
 * Resolves the default `set_model` choice against the live listing.
 *
 * When the operator explicitly set `AGY_DEFAULT_MODEL`, a missing model fails
 * loudly as an `InvalidRequestError`. When unset, the bridge picks the first
 * offered candidate from `DEFAULT_MODEL_CANDIDATES`, falling back to the first
 * listed model, so first-run onboarding never crashes on account model drift.
 */
export async function resolveDefaultChoice(
  cfg: Config,
  models: ModelRegistry,
): Promise<ModelPreference | null> {
  const available = await models.available();
  if (!available || available.length === 0) return null;

  if (cfg.defaultModel) {
    const id = resolveEntry(cfg.defaultModel, available);
    if (!id) {
      throw new InvalidRequestError(
        `AGY_DEFAULT_MODEL "${cfg.defaultModel}" is not offered by this installation. ` +
          `Run agy models and choose an available default or call set_model with a listed ID.`,
      );
    }
    const pick = await resolveSelection(cfg.defaultModel, cfg.defaultEffort, available, models);
    const tier = available.find((m) => m.id === pick.model)?.effort;
    return { model: pick.model!, ...(isEffort(tier) ? { effort: tier } : {}), setAt: "" };
  }

  for (const entry of DEFAULT_MODEL_CANDIDATES) {
    if (!resolveEntry(entry, available)) continue;
    try {
      const pick = await resolveSelection(entry, cfg.defaultEffort, available, models);
      const tier = available.find((m) => m.id === pick.model)?.effort;
      return { model: pick.model!, ...(isEffort(tier) ? { effort: tier } : {}), setAt: "" };
    } catch {
      // Candidate lacks the operator's AGY_EFFORT tier; try the next default candidate.
    }
  }

  const fallback =
    (cfg.defaultEffort ? available.find((m) => m.effort === cfg.defaultEffort) : undefined) ??
    available[0]!;
  return {
    model: fallback.id,
    ...(isEffort(fallback.effort) ? { effort: fallback.effort } : {}),
    setAt: "",
  };
}

/** Picks the base selector/ID when `set_model` is called with only an `effort`. */
export function defaultEntryForEffort(cfg: Config, available: ModelInfo[]): string | undefined {
  if (cfg.defaultModel) return cfg.defaultModel;
  const candidate = DEFAULT_MODEL_CANDIDATES.find((entry) => resolveEntry(entry, available));
  return candidate ?? available[0]?.id;
}

/**
 * The models to try, in order, each with the `--effort` it will be sent.
 *
 * A requested effort belongs to the primary model only — the caller's
 * `model`, else the user's `set_model` choice, else the chain's head.
 * Re-tiering the fallbacks as well would turn a lower-tier fallback back into
 * the higher tier that just hit its quota, so they keep the tier their name
 * carries. No effort is invented for an untiered fallback.
 */
export async function resolveRoute(
  req: RouteRequest,
  pref: ModelPreference | null,
  cfg: Config,
  models: ModelRegistry,
): Promise<Route> {
  if (req.conversationId && !req.model) {
    if (req.effort) {
      throw new InvalidRequestError(
        "An effort-only follow_up cannot be verified because this bridge does not know the " +
          "conversation's current model. Include its listed model ID (or a family selector) " +
          "with the effort, or omit effort to preserve the conversation's choice.",
      );
    }
    return { candidates: [{}] };
  }

  const available = await models.available();
  if (req.model) {
    // A call-local model selection never inherits the saved model's effort.
    if (available) {
      return { candidates: [await resolveSelection(req.model, req.effort, available, models)] };
    }
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(req.model)) {
      throw new InvalidRequestError(
        "Model discovery is unavailable, so a bridge selector or display label cannot be " +
          "converted to a CLI ID. Check agy models or provide an exact CLI model ID; nothing was dispatched.",
      );
    }
    const resolution = await models.resolveChain({ explicit: req.model, chain: [] });
    const pick = await models.forEffort(resolution.models[0], req.effort);
    return { candidates: [pick ?? { model: resolution.models[0] }], note: resolution.note };
  }

  if (pref) {
    if (!available || !resolveEntry(pref.model, available)) {
      throw new InvalidRequestError(
        `Saved model "${pref.model}" cannot be verified in agy models. No replacement was ` +
          `chosen and the saved preference was kept. Run agy models, then call set_model ` +
          `with an available model ID to recover.`,
      );
    }
    const saved = available.find((m) => m.id === resolveEntry(pref.model, available));
    if (pref.effort && saved?.effort !== pref.effort) {
      throw new InvalidRequestError(
        `Saved model "${pref.model}" and effort "${pref.effort}" disagree with the listing. ` +
          `Call set_model with the exact variant you intend; the preference was kept unchanged.`,
      );
    }
  }

  const resolution = await models.resolveChain({
    chain: [...(pref ? [pref.model] : []), ...(req.chain ?? [])],
    defaultModel: cfg.defaultModel,
  });
  const tierOf = (id: string) => available?.find((m) => m.id === id)?.effort;

  const candidates: Candidate[] = [];
  for (const [i, model] of resolution.models.entries()) {
    if (!model) {
      candidates.push({});
      continue;
    }
    // Request effort deliberately re-tiers an automatic choice. A fixed saved
    // choice otherwise keeps its own tier, regardless of environment defaults.
    const primaryEffort = req.effort ?? (pref ? undefined : cfg.defaultEffort);
    const pick =
      i === 0
        ? await models.forEffort(model, primaryEffort)
        : tierOf(model)
          ? { model }
          : await models.forEffort(model, undefined);
    const candidate: Candidate = pick ?? { model };
    if (!candidates.some((c) => c.model === candidate.model)) candidates.push(candidate);
  }
  return { candidates, ...(resolution.note ? { note: resolution.note } : {}) };
}

/**
 * Resolves explicit or automatic fan-out legs against the live model inventory
 * before any leg is dispatched.
 */
export async function prepareFanoutLegs(
  legs: FanoutLeg[],
  effort: Effort | undefined,
  models: ModelRegistry,
): Promise<FanoutLeg[]> {
  if (!legs.some((leg) => leg.model !== undefined || leg.selectors !== undefined)) {
    return legs;
  }
  const available = await models.available();
  if (!available) {
    throw new InvalidRequestError(
      "Cannot verify council membership because agy models could not be read. " +
        "Nothing was dispatched. Check the CLI and authentication, then try again.",
    );
  }
  const prepared: FanoutLeg[] = [];
  const effective = new Set<string>();
  const unavailable: string[] = [];

  for (const leg of legs) {
    if (leg.selectors) {
      let chosen: { id: string; selector: string } | undefined;
      for (const selector of leg.selectors) {
        if (!resolveEntry(selector, available)) continue;
        const pick = await resolveSelection(selector, effort, available, models);
        const id = pick.model!;
        if (effective.has(id)) continue;
        chosen = { id, selector };
        break;
      }
      if (!chosen) {
        unavailable.push(leg.label);
        continue;
      }
      effective.add(chosen.id);
      prepared.push({ ...leg, model: chosen.id, label: chosen.id, selectors: undefined });
      continue;
    }
    if (!leg.model) {
      prepared.push(leg);
      continue;
    }
    if (leg.automatic && !resolveEntry(leg.model, available)) {
      unavailable.push(leg.label);
      continue;
    }
    const pick = await resolveSelection(leg.model, effort, available, models);
    const id = pick.model!;
    if (effective.has(id)) {
      if (leg.automatic) continue;
      throw new InvalidRequestError(
        `Council selections resolve to the same model "${id}" more than once. ` +
          "Choose distinct listed variants; nothing was dispatched.",
      );
    }
    effective.add(id);
    prepared.push({ ...leg, model: id });
  }

  if (!prepared.length) {
    throw new InvalidRequestError(
      "None of the default council's models are listed by this agy account. " +
        "Pass explicit available models or use a single-model call; nothing was dispatched.",
    );
  }
  // Missing automatic members are visible without spending a paid leg.
  for (const label of unavailable) {
    prepared.push({ label: `${label} (unavailable)`, automatic: true });
  }
  return prepared;
}
