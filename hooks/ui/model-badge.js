/**
 * The one place the monitor turns a run's model and effort into words.
 *
 * Every view prints what `modelBadge` returns and formats no model itself.
 * Model IDs and names come from `agy` output, so they are untrusted text:
 * every string is sanitized and clipped. The badge never claims a model ran
 * before the bridge reported execution (`actualModel`), and it needs no
 * subprocess: the label comes from the ID, or from the model list of the last
 * full status that the snapshot already holds.
 */
import { sanitizeText } from "../parser.js";

const EFFORT_WORDS = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  thinking: "Thinking",
};
const VENDORS = new Set(["gemini", "claude", "gpt", "openai", "anthropic", "google"]);
const MAX_MODEL_CHARS = 80;

function clean(value) {
  if (typeof value !== "string") return "";
  return sanitizeText(value, MAX_MODEL_CHARS).trim();
}

function effortWord(value) {
  const key = clean(value).toLowerCase();
  return EFFORT_WORDS[key] ?? "";
}

/** `gemini-4-neon-xhigh` → `{ family: "Neon", effort: "XHigh" }`. */
export function parseModelId(id) {
  const tokens = clean(id)
    .toLowerCase()
    .split(/[-_\s]+/)
    .filter(Boolean);
  if (tokens.length === 0) return { family: "", effort: "" };
  const last = tokens[tokens.length - 1];
  const effort = EFFORT_WORDS[last] ?? "";
  const body = effort ? tokens.slice(0, -1) : tokens;
  const words = body.filter((t, i) => !(i === 0 && VENDORS.has(t)) && !/^\d+(\.\d+)*$/.test(t));
  const family = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return { family, effort };
}

/** The listed display name for an ID, from the snapshot's model list. */
function listedName(id, inventory) {
  if (!Array.isArray(inventory)) return "";
  const hit = inventory.find((m) => m && typeof m === "object" && m.id === id);
  return hit ? clean(hit.name) : "";
}

function shortOf(id) {
  const { family, effort } = parseModelId(id);
  const name = family || clean(id);
  return effort ? `${name} ${effort}` : name;
}

/** The bridge reported earlier attempts: a `failover:` header or an attempts list. */
function failedOver(task) {
  return (
    task.failedOver === true || (typeof task.failover === "string" && task.failover.trim() !== "")
  );
}

/**
 * What a task ran on, or will run on.
 *
 * @returns null when the task reports no model; else
 *   `{ short, full, effort, basis, failover?, conflict?, legs? }` where
 *   `basis` is `actual` (a turn ran on it), `planned` or `requested`.
 */
export function modelBadge(task, inventory) {
  if (!task || typeof task !== "object") return null;
  const actual = clean(task.actualModel);
  const planned = clean(task.model);
  const requested = clean(task.requestedModel);
  const id = actual || planned || requested;
  const legs = legSummary(task);
  if (!id)
    return legs ? { short: legs.text, full: legs.text, effort: "", basis: "planned", legs } : null;
  const basis = actual ? "actual" : planned ? "planned" : "requested";
  const parsed = parseModelId(id);
  const stated = effortWord(task.effort);
  // What ran wins: an ID's own effort beats a differing requested effort.
  const effort = parsed.effort || stated;
  const conflict = Boolean(parsed.effort && stated && parsed.effort !== stated);
  const short = parsed.effort || !effort ? shortOf(id) : `${shortOf(id)} ${effort}`;
  const listed = listedName(id, inventory);
  const full = listed || (effort && !parsed.effort ? `${clean(id)} (${effort})` : clean(id));
  const badge = { short, full, effort, basis };
  // Only attempt evidence proves a failover: a requested selector or label that
  // resolved to another ID (gemini-neon@latest -> gemini-4-neon-xhigh) is normal.
  if (failedOver(task) && actual) {
    badge.failover =
      requested && requested !== actual ? `${shortOf(requested)} → ${short}` : `→ ${short}`;
  }
  if (conflict) badge.conflict = `requested ${stated}, ran ${parsed.effort}`;
  if (legs) badge.legs = legs;
  return badge;
}

/**
 * A fan-out's models in one phrase: `3× Neon XHigh` when every leg reports
 * the same model, `3 models` when they differ, nothing when no leg reports.
 */
export function legSummary(task) {
  const legs = Array.isArray(task?.fanout?.legs) ? task.fanout.legs : [];
  const models = legs.map((leg) => clean(leg?.model)).filter(Boolean);
  if (models.length === 0) return null;
  const distinct = new Set(models);
  if (distinct.size === 1) {
    return { mixed: false, count: models.length, text: `${models.length}× ${shortOf(models[0])}` };
  }
  return { mixed: true, count: models.length, text: `${distinct.size} models` };
}

/** One leg's short model label, or "" when it reports none. */
export function legModel(leg) {
  const id = clean(leg?.model);
  return id ? shortOf(id) : "";
}

/** What a screen reader hears: words, no glyphs. */
export function spokenBadge(badge) {
  if (!badge) return "";
  const parts = [`model ${badge.full}`];
  if (badge.effort) parts.push(`effort ${badge.effort}`);
  parts.push(badge.basis === "actual" ? "ran" : badge.basis);
  if (badge.failover) {
    // "→ Flash High" (no requested model) has no "from" part to speak.
    const from = badge.failover.startsWith("→") ? "" : badge.failover.split(" → ")[0];
    parts.push(from ? `failed over from ${from}` : "failed over");
  }
  return parts.join(", ");
}
