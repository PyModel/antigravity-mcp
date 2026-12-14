import { AgyFailure, InvalidRequestError, markNotStarted, SIGN_IN_ADVICE } from "./failure.js";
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
  "claude-sonnet@latest-high",
  "claude-sonnet@latest",
  "claude-opus@latest-high",
  "claude-opus@latest",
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
  /** A saved choice that survived family filtering and effort reconciliation. */
  savedPin?: string;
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
  toolName?: string;
  conversationId?: string;
  model?: string;
  effort?: Effort;
  chain?: string[];
  /** Model families (or vendor prefixes like "gemini" / "claude") to exclude from routing. */
  excludeFamilies?: string[];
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
  return (await models.forEffort(id, effort, available)) ?? { model: id };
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
  preloaded?: ModelInfo[] | null,
): Promise<ModelPreference | null> {
  const available = preloaded !== undefined ? preloaded : await models.available();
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

/** True when `info` belongs to any family or vendor prefix in `excluded`. */
export function matchesExcludedFamily(info: ModelInfo, excluded: readonly string[]): boolean {
  const fam = info.family.toLowerCase();
  const id = info.id.toLowerCase();
  for (const raw of excluded) {
    const needle = raw.trim().toLowerCase();
    if (!needle) continue;
    if (
      fam === needle ||
      fam.startsWith(`${needle}-`) ||
      id === needle ||
      id.startsWith(`${needle}-`)
    ) {
      return true;
    }
  }
  return false;
}

/** Resolves a model ID, display name, or family string into a normalized family name. */
export function familyOfModel(modelOrFamily: string, available: ModelInfo[] | null): string {
  if (available) {
    const id = resolveEntry(modelOrFamily, available);
    const info = available.find((m) => m.id === (id ?? modelOrFamily) || m.name === modelOrFamily);
    if (info) return info.family;
  }
  return modelOrFamily.trim().toLowerCase();
}

/**
 * The models to try, in order, each with the `--effort` it will be sent.
 *
 * Precedence:
 *  - Explicit per-call `model` wins unconditionally.
 *  - `adversarial_review` prefers dedicated `pref.reviewerModel` / `AGY_REVIEWER_MODEL`
 *    / `AGY_MODEL_ADVERSARIAL_REVIEW` ahead of its chain instead of the implementer's `pref.model`.
 *  - Any tool with `AGY_MODEL_<TOOL>` leads with that model.
 *  - `excludeFamilies` (e.g. from `different_family_from_session` or `exclude_model_family`)
 *    filters out every candidate in those families (including `pref.model`) so reviews stay independent.
 *  - Per-tool effort defaults (`pref.toolEfforts[tool]`, `AGY_EFFORT_<TOOL>`) re-tier the
 *    primary model cleanly to its listed sibling when available.
 */
export async function resolveRoute(
  req: RouteRequest,
  pref: ModelPreference | null,
  cfg: Config,
  models: ModelRegistry,
  preloaded?: ModelInfo[] | null,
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

  const available = preloaded !== undefined ? preloaded : await models.available();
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
    const resolution = await models.resolveChain({ explicit: req.model, chain: [] }, available);
    const pick = await models.forEffort(resolution.models[0], req.effort, available);
    return { candidates: [pick ?? { model: resolution.models[0] }], note: resolution.note };
  }

  const toolName = req.toolName;
  const isReview = toolName === "adversarial_review";
  const dedicatedReviewer = isReview
    ? (pref?.reviewerModel ?? cfg.reviewerModel ?? cfg.perToolModels["adversarial_review"])
    : undefined;
  const perToolModel = toolName && !isReview ? cfg.perToolModels[toolName] : undefined;
  const useSavedDefault = Boolean(pref) && !dedicatedReviewer && !perToolModel;

  if (useSavedDefault && pref) {
    if (!available) {
      const listErr = models.lastError();
      if (listErr?.kind === "unauthenticated") {
        throw markNotStarted(
          new AgyFailure(
            "unauthenticated",
            `agy is not signed in (${listErr.message}). ${SIGN_IN_ADVICE}`,
          ),
        );
      }
      if (listErr?.kind === "not_installed") {
        throw markNotStarted(
          new AgyFailure("not_installed", `agy CLI is not installed (${listErr.message}).`),
        );
      }
      if ((req.excludeFamilies ?? []).length > 0) {
        throw new InvalidRequestError(
          "Cannot verify the model-family exclusion: `agy models` could not be read. " +
            "Nothing was dispatched. Retry once agy models works, or pass an explicit `model`.",
        );
      }
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(pref.model)) {
        const why = listErr ? ` (${listErr.message})` : "";
        throw new InvalidRequestError(
          `Saved model "${pref.model}" cannot be verified because \`agy models\` failed${why}. ` +
            "No replacement was chosen and the saved preference was kept. Check agy status/auth or pass an explicit CLI model ID.",
        );
      }
      const causeSuffix = listErr ? ` (${listErr.message})` : "";
      if (req.effort) {
        throw new InvalidRequestError(
          `Cannot resolve effort "${req.effort}" for saved model "${pref.model}" because \`agy models\` failed${causeSuffix}. ` +
            "Omit `effort` or pass the exact variant model ID directly.",
        );
      }
      return {
        candidates: [{ model: pref.model }],
        savedPin: pref.model,
        note: `could not list agy models${causeSuffix}; passing saved model through unvalidated`,
      };
    }
    if (!resolveEntry(pref.model, available)) {
      const offered = available.map((m) => m.id).join(", ");
      throw new InvalidRequestError(
        `Saved model "${pref.model}" cannot be verified in agy models. No replacement was ` +
          `chosen and the saved preference was kept. Run agy models, then call set_model ` +
          `with an available model ID to recover. Available: ${offered}.`,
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

  const leadModel = dedicatedReviewer ?? perToolModel ?? (pref ? pref.model : undefined);
  // Without the live inventory no candidate can be checked against the excluded
  // families, so dispatching would only hope for independence (ROUTE-1).
  if ((req.excludeFamilies ?? []).length > 0 && !available) {
    throw new InvalidRequestError(
      "Cannot verify the model-family exclusion: `agy models` could not be read. " +
        "Nothing was dispatched. Retry once agy models works, or pass an explicit `model`.",
    );
  }
  const excludeList = (req.excludeFamilies ?? [])
    .map((f) => familyOfModel(f, available))
    .filter(Boolean);

  const resolution = await models.resolveChain(
    {
      chain: [...(leadModel ? [leadModel] : []), ...(req.chain ?? [])],
      defaultModel: cfg.defaultModel,
    },
    available,
  );

  const filteredModels =
    excludeList.length > 0 && available
      ? resolution.models.filter((id) => {
          if (!id) return true;
          const info = available.find((m) => m.id === id);
          return !info || !matchesExcludedFamily(info, excludeList);
        })
      : resolution.models;

  // If the tool's own chain was exhausted after family exclusion, search the full live
  // inventory for any other family (preferring high/medium tiers) before failing.
  let finalModels = filteredModels;
  if (excludeList.length > 0 && available && finalModels.length === 0) {
    const others = available.filter((m) => !matchesExcludedFamily(m, excludeList));
    if (others.length === 0) {
      throw new InvalidRequestError(
        `No available model outside excluded family (${excludeList.join(", ")}). ` +
          `Available: ${available.map((m) => m.id).join(", ")}.`,
      );
    }
    const preferredOrder = ["high", "medium", "xhigh", "max", "low", "thinking", undefined];
    const rank = (effort: string | undefined) => {
      const idx = preferredOrder.indexOf(effort);
      return idx >= 0 ? idx : preferredOrder.length;
    };
    others.sort((a, b) => rank(a.effort) - rank(b.effort) || a.id.localeCompare(b.id));
    finalModels = others.map((m) => m.id);
  }

  const tierOf = (id: string) => available?.find((m) => m.id === id)?.effort;
  const toolEffortDefault =
    (toolName ? pref?.toolEfforts?.[toolName] : undefined) ??
    (isReview && dedicatedReviewer ? pref?.reviewerEffort : undefined) ??
    (toolName ? cfg.perToolEfforts[toolName] : undefined);
  const explicitEffort = req.effort;
  const primaryEffort =
    explicitEffort ?? toolEffortDefault ?? (pref ? undefined : cfg.defaultEffort);

  const saved =
    leadModel && available && (useSavedDefault || (isReview && pref?.reviewerModel))
      ? resolveEntry(leadModel, available)
      : undefined;
  let savedPin: string | undefined;
  const candidates: Candidate[] = [];
  for (const [i, model] of finalModels.entries()) {
    if (!model) {
      candidates.push({});
      continue;
    }
    let pick: Candidate | undefined;
    if (i === 0) {
      if (explicitEffort) {
        pick = await models.forEffort(model, explicitEffort, available);
      } else if (primaryEffort) {
        try {
          pick = await models.forEffort(model, primaryEffort, available);
        } catch {
          // A per-tool or env default effort that a model does not offer falls
          // back to the model's own tier rather than breaking automatic routing.
          pick = { model };
        }
      } else {
        pick = { model };
      }
    } else {
      pick = tierOf(model) ? { model } : await models.forEffort(model, undefined, available);
    }
    const candidate: Candidate = pick ?? { model };
    // The effort re-tier can land on a sibling ID the family filter would have
    // dropped; check the picked ID too (ROUTE-3).
    const picked = candidate.model ? available?.find((m) => m.id === candidate.model) : undefined;
    if (excludeList.length > 0 && picked && matchesExcludedFamily(picked, excludeList)) continue;
    if (i === 0 && model === saved) savedPin = candidate.model;
    if (!candidates.some((c) => c.model === candidate.model)) candidates.push(candidate);
  }
  if (excludeList.length > 0 && candidates.length === 0) {
    throw new InvalidRequestError(
      `No available model outside excluded family (${excludeList.join(", ")}). Nothing was dispatched.`,
    );
  }
  return {
    candidates,
    ...(savedPin ? { savedPin } : {}),
    ...(resolution.note ? { note: resolution.note } : {}),
  };
}

/**
 * Resolves explicit or automatic fan-out legs against the live model inventory
 * before any leg is dispatched.
 */
export async function prepareFanoutLegs(
  legs: FanoutLeg[],
  effort: Effort | undefined,
  models: ModelRegistry,
  preloaded?: ModelInfo[] | null,
): Promise<FanoutLeg[]> {
  if (!legs.some((leg) => leg.model !== undefined || leg.selectors !== undefined)) {
    return legs;
  }
  const available = preloaded !== undefined ? preloaded : await models.available();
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
        let pick: Candidate;
        try {
          pick = await resolveSelection(selector, effort, available, models);
        } catch {
          // Selector lacks the requested effort tier; try the next selector in this slot.
          continue;
        }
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
    let pick: Candidate;
    try {
      pick = await resolveSelection(leg.model, effort, available, models);
    } catch (err) {
      if (leg.automatic) {
        unavailable.push(leg.label);
        continue;
      }
      throw err;
    }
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
