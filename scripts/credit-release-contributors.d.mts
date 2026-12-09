import type {
  GitHubClientConfig,
  IssueCreditMeta,
  NewContributorEntry,
  PrCreditMeta,
} from "./release-contributors-github.mjs";

export type { GitHubClientConfig, IssueCreditMeta, NewContributorEntry, PrCreditMeta };

export interface ReleaseCreditExtras {
  newContributors?: readonly NewContributorEntry[];
  reviewers?: readonly string[];
  reporters?: readonly string[];
}

export function isBotLogin(login: string | null | undefined, type?: string): boolean;
export function extractCoAuthorLogins(message: string): string[];
export function dedupeLogins(
  logins: readonly (string | null | undefined)[],
  opts?: { sort?: boolean },
): string[];
export function formatThankYouLine(contributors: readonly string[]): string;
export function formatNewContributorsSection(
  newContributors: readonly NewContributorEntry[],
): string;
export function wrapLine(text: string, maxWidth?: number): string;
export function parseCompareBaseTag(text: string): string | null;
export function extractReferencedCommitShas(text: string): string[];
export function parseVersionFromText(text: string): string | null;
export function enrichReleaseNotes(
  notes: string,
  commitAuthorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
  extras?: ReleaseCreditExtras,
): string;
export function enrichPullRequestBody(
  prBody: string,
  commitAuthorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
  extras?: ReleaseCreditExtras,
): string;
export function enrichChangelogTopSection(
  changelog: string,
  version: string | null,
  commitAuthorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
  extras?: ReleaseCreditExtras,
): string;
export function buildReleaseCommitMessage(
  currentMessage: string,
  contributors: readonly string[],
  extras?: ReleaseCreditExtras,
): string;

export function collectContributors(options: {
  repo: string;
  baseTag: string | null;
  headRef: string | null;
  referencedShas?: readonly string[];
  client: GitHubClientConfig;
  maxComparePages?: number;
  maxCommitListPages?: number;
  includeExtras?: boolean;
  includeNewContributors?: boolean;
}): Promise<{
  commitAuthorsBySha: Map<string, string[]>;
  contributors: string[];
  newContributors: NewContributorEntry[];
  reviewers: string[];
  reporters: string[];
  prNumbers: number[];
  prMeta: Map<number, PrCreditMeta>;
  issueMeta: Map<number, IssueCreditMeta>;
}>;

export function creditReleasePullRequest(options: {
  repo: string;
  prNumber: number;
  client: GitHubClientConfig;
}): Promise<{
  prUpdated: boolean;
  commitUpdated: boolean;
  contributors: string[];
  newContributors: NewContributorEntry[];
  reviewers: string[];
  reporters: string[];
}>;

export function creditPublishedRelease(options: {
  repo: string;
  releaseId?: number;
  tagName?: string;
  client: GitHubClientConfig;
}): Promise<{
  releaseUpdated: boolean;
  contributors: string[];
  newContributors: NewContributorEntry[];
  reviewers: string[];
  reporters: string[];
}>;
