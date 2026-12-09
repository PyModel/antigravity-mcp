export function isBotLogin(login: string | null | undefined, type?: string): boolean;
export function extractCoAuthorLogins(message: string): string[];
export function dedupeLogins(
  logins: readonly (string | null | undefined)[],
  opts?: { sort?: boolean },
): string[];
export function formatThankYouLine(contributors: readonly string[]): string;
export function wrapLine(text: string, maxWidth?: number): string;
export function parseCompareBaseTag(text: string): string | null;
export function extractReferencedCommitShas(text: string): string[];
export function parseVersionFromText(text: string): string | null;
export function enrichReleaseNotes(
  notes: string,
  commitAuthorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
): string;
export function enrichPullRequestBody(
  prBody: string,
  commitAuthorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
): string;
export function enrichChangelogTopSection(
  changelog: string,
  version: string | null,
  commitAuthorsBySha: ReadonlyMap<string, readonly string[]>,
  contributors: readonly string[],
): string;
export function buildReleaseCommitMessage(
  currentMessage: string,
  contributors: readonly string[],
): string;

export interface GitHubClientConfig {
  apiBase?: string;
  token?: string;
  fetchFn?: typeof fetch;
  retryDelayMs?: number;
}

export function collectContributors(options: {
  repo: string;
  baseTag: string | null;
  headRef: string | null;
  referencedShas?: readonly string[];
  client: GitHubClientConfig;
  maxComparePages?: number;
  maxCommitListPages?: number;
}): Promise<{ commitAuthorsBySha: Map<string, string[]>; contributors: string[] }>;

export function creditReleasePullRequest(options: {
  repo: string;
  prNumber: number;
  client: GitHubClientConfig;
}): Promise<{ prUpdated: boolean; commitUpdated: boolean; contributors: string[] }>;

export function creditPublishedRelease(options: {
  repo: string;
  releaseId?: number;
  tagName?: string;
  client: GitHubClientConfig;
}): Promise<{ releaseUpdated: boolean; contributors: string[] }>;
