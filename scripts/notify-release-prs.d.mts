import type { GitHubClientConfig } from "./release-contributors-github.mjs";

export function releaseMarker(tagName: string): string;
export function hasReleaseMarker(comments: readonly { body?: string }[], tagName: string): boolean;
export function buildReleaseComment(options: {
  tagName: string;
  releaseUrl?: string;
  packageName?: string;
  version?: string;
  recipient?: string | null;
  kind: "pr" | "issue";
}): string;
export function notifyReleasedItems(options: {
  repo: string;
  tagName: string;
  version?: string;
  packageName?: string;
  client: GitHubClientConfig;
}): Promise<{
  tagName: string;
  notifiedPrs: number[];
  notifiedIssues: number[];
  skipped: number[];
}>;
