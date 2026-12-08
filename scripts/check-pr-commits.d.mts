export interface PrCommit {
  sha: string;
  message: string;
}

export interface CommitFailure {
  sha: string;
  subject: string;
  output: string;
}

export function fetchPrCommits(opts: {
  repo: string;
  prNumber: number;
  token?: string;
  apiBase?: string;
  fetchFn?: typeof fetch;
  expectedCount?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}): Promise<PrCommit[]>;

export function readLocalGitCommits(fromRef: string, toRef: string, cwd?: string): PrCommit[];

export function lintCommitMessages(
  commits: readonly PrCommit[],
  lintFn: (message: string) => { ok: boolean; output: string },
): CommitFailure[];
