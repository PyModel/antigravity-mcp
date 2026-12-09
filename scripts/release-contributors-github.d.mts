export const DEFAULT_API_BASE: string;

export interface GitHubClientConfig {
  apiBase?: string;
  token?: string;
  fetchFn?: typeof fetch;
  retryDelayMs?: number;
}

export interface NewContributorEntry {
  login: string;
  prNumber: number | null;
}

export interface PrCreditMeta {
  author: string | null;
  closingIssues: number[];
}

export interface IssueCreditMeta {
  reporter: string | null;
  state: string;
}

export function encodeRefPath(ref: string): string;
export function isBotLogin(login: string | null | undefined, type?: string): boolean;
export function dedupeLogins(
  logins: readonly (string | null | undefined)[],
  opts?: { sort?: boolean },
): string[];
export function parsePrNumberFromSubject(subject: string): number | null;
export function parseClosingIssueNumbers(text: string, repo?: string): number[];
export function githubRequest(
  client: GitHubClientConfig,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<unknown>;
export function listIssueComments(
  repo: string,
  issueNumber: number,
  client: GitHubClientConfig,
  maxPages?: number,
): Promise<{ comments: Array<{ body?: string }>; truncated: boolean }>;
export function findNewContributors(options: {
  repo: string;
  baseTag: string | null;
  contributors: readonly string[];
  earliestPrByAuthor?: ReadonlyMap<string, number>;
  client: GitHubClientConfig;
}): Promise<NewContributorEntry[]>;
export function collectReviewersAndReporters(options: {
  repo: string;
  prNumbers?: readonly number[];
  commitClosingIssues?: readonly number[];
  codeContributors?: readonly string[];
  prCache?: Map<number, unknown>;
  client: GitHubClientConfig;
}): Promise<{
  reviewers: string[];
  reporters: string[];
  allReviewers: string[];
  allReporters: string[];
  prMeta: Map<number, PrCreditMeta>;
  issueMeta: Map<number, IssueCreditMeta>;
}>;
