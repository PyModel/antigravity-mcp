/**
 * The look of the release notes in the release PR, `CHANGELOG.md` and the GitHub
 * release: one short line per change with a link to its pull request, and one section
 * that thanks people from outside the project.
 */
import { dedupeLogins } from "./release-contributors-github.mjs";

/** A change as release-please writes it: text, commit link, then optional names and issues. */
const CHANGE_RE =
  /^(\s*[*-]\s.*?)\s+(\(\[[0-9a-f]{7,40}\]\([^)\s]+\/commit\/([0-9a-f]{7,40})\)\))(?:\s+by\s+(@[\w-]+(?:,\s*@[\w-]+)*))?(?:,\s+(?:closes|refs)\s.*)?$/i;
const PR_LINK_RE = /\(\[#(\d+)\]\(([^)\s]+)\/issues\/\1\)\)$/;
const THANKS_HEADING = "### Thanks";
const CREDIT_SECTIONS_RE =
  /\n*### (?:New Contributors|Contributors|Thanks)\n[\s\S]*?(?=\n##|\n### |\s*$)/g;

/** `logins` without bots, duplicates and maintainers. */
export function outsideLogins(logins, maintainers = [], opts = {}) {
  const own = new Set(maintainers.map((m) => m.toLowerCase()));
  return dedupeLogins(logins, opts).filter((login) => !own.has(login.toLowerCase()));
}

/** Joins words as in a sentence: `a`, `a and b`, `a, b, and c`. */
export function joinWords(words) {
  if (words.length <= 2) return words.join(" and ");
  return `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;
}

export function mentionList(logins) {
  return joinWords(dedupeLogins(logins, { sort: true }).map((login) => `@${login}`));
}

/**
 * Shortens one change line. A commit without a pull request keeps its commit link, so
 * that every line leads somewhere. Any other line comes back unchanged.
 * `authorsBySha` holds the logins of a commit under its full and its 7-digit SHA.
 */
export function shortenChange(line, authorsBySha, maintainers = []) {
  const match = CHANGE_RE.exec(line);
  if (!match) return line;
  const [, text, commitLink, sha, named = ""] = match;
  const linked = PR_LINK_RE.test(text)
    ? text.replace(PR_LINK_RE, "([#$1]($2/pull/$1))")
    : `${text} ${commitLink}`;
  const key = sha.toLowerCase();
  const known = authorsBySha.get(key) ?? authorsBySha.get(key.slice(0, 7));
  const authors = outsideLogins(known ?? named.split(/,\s*/), maintainers);
  return authors.length ? `${linked} by ${authors.map((a) => `@${a}`).join(", ")}` : linked;
}

/** One section for everyone from outside, or an empty string when there is nobody. */
export function formatThanks(contributors, extras = {}) {
  const { reviewers = [], reporters = [], newContributors = [], maintainers = [] } = extras;
  const roles = [
    [contributors, "contributing"],
    [reviewers, "reviewing"],
    [reporters, "reporting issues"],
  ]
    .map(([logins, role]) => [mentionList(outsideLogins(logins, maintainers)), role])
    .filter(([mentions]) => mentions)
    .map(([mentions, role]) => `${mentions} for ${role}`);
  if (roles.length === 0) return "";

  const first = new Map(newContributors.map((c) => [String(c?.login).toLowerCase(), c.prNumber]));
  const newcomers = outsideLogins(
    newContributors.map((c) => c?.login),
    maintainers,
    { sort: true },
  ).map((login) => {
    const pr = first.get(login.toLowerCase());
    return `* @${login} made their first contribution${pr ? ` in #${pr}` : ""}`;
  });
  const lines = [`Thanks to ${joinWords(roles)}.`];
  if (newcomers.length) lines.push("", ...newcomers);
  return `${THANKS_HEADING}\n\n${lines.join("\n")}`;
}

/** Applies the style to the notes of one release. Notes in this style stay as they are. */
export function styleReleaseNotes(notes, authorsBySha, contributors, extras = {}) {
  const normalized = String(notes ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!normalized) return normalized;
  const body = normalized
    .split("\n")
    .map((line) => shortenChange(line, authorsBySha, extras.maintainers))
    .join("\n")
    .replace(CREDIT_SECTIONS_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return [body, formatThanks(contributors, extras)].filter(Boolean).join("\n\n");
}
