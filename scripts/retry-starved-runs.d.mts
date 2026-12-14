import type { GitHubClientConfig } from "./release-contributors-github.mjs";

export const STARVED_PATTERN: RegExp;

export interface WorkflowRunLike {
  id?: number;
  conclusion?: string | null;
  run_attempt?: number;
  head_sha?: string;
  head_branch?: string;
  event?: string;
  head_repository?: { full_name?: string } | null;
  pull_requests?: Array<{ number?: number }>;
}

export interface WorkflowJobLike {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
}

export interface StarvedRerunDecision {
  rerun: boolean;
  reason: string;
  starved?: string[];
}

export function decideStarvedRerun(options: {
  run: WorkflowRunLike;
  jobs: readonly WorkflowJobLike[];
  annotations: ReadonlyMap<number, readonly string[]>;
  aggregateJobs?: readonly string[];
  maxAttempts?: number;
  currentHeadSha?: string;
}): StarvedRerunDecision;

export function retryStarvedRun(options: {
  repo: string;
  run: WorkflowRunLike;
  aggregateJobs: readonly string[];
  maxAttempts: number;
  client: GitHubClientConfig;
  log: (line: string) => void;
}): Promise<StarvedRerunDecision>;
