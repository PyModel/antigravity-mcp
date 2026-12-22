import type { NewContributorEntry } from "./release-contributors-github.mjs";

export interface ReleaseCreditExtras {
  newContributors?: readonly NewContributorEntry[];
  reviewers?: readonly string[];
  reporters?: readonly string[];
  /** Logins that are never named: the project does not thank itself. */
  maintainers?: readonly string[];
}

export function outsideLogins(
  logins: readonly (string | null | undefined)[],
  maintainers?: readonly string[],
  opts?: { sort?: boolean },
): string[];
export function joinWords(words: readonly string[]): string;
export function mentionList(logins: readonly string[]): string;
export function shortenChange(
  line: string,
  authorsBySha: ReadonlyMap<string, readonly string[]>,
  maintainers?: readonly string[],
): string;
export function formatThanks(contributors: readonly string[], extras?: ReleaseCreditExtras): string;
export function styleReleaseNotes(
  notes: string,
  authorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
  extras?: ReleaseCreditExtras,
): string;
