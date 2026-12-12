/** Resolves to the parsed JSON body, or undefined for a 404. */
export type GitHubApi = (
  method: string,
  route: string,
  body?: Record<string, unknown>,
) => Promise<unknown>;

export function githubApi(opts: {
  token: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): GitHubApi;

export function readVerifiedBundle(
  pluginRoot: string,
  meta: { name: string; version: string },
): { files: { path: string; body: Buffer }[]; manifestSha256: string };

export function promoteStable(opts: {
  api: GitHubApi;
  repo: string;
  tag: string;
  pluginRoot: string;
  expectManifestSha256?: string;
  log?: (line: string) => void;
}): Promise<{ action: "unchanged" | "advanced" | "created"; stable: string }>;
