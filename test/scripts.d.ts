declare module "../scripts/check-guards.mjs" {
  export function extractMarkdownAnchors(markdown: string): Set<string>;
  export function checkMarkdownLinks(root: string): string[];
  export function checkConfigEnvParity(root: string): string[];
  export function checkVersionPins(root: string): string[];
  export function checkNoBlockingStdinRead(root: string): string[];
  export function checkWorkflows(root: string): string[];
  export function checkPluginManifests(root: string): string[];
  export function runAllGuards(root?: string): string[];
}

declare module "../scripts/check-pr-commits.mjs" {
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
  }): Promise<PrCommit[]>;
  export function readLocalGitCommits(fromRef: string, toRef: string, cwd?: string): PrCommit[];
  export function lintCommitMessages(
    commits: readonly PrCommit[],
    lintFn: (message: string) => { ok: boolean; output: string },
  ): CommitFailure[];
}

declare module "../scripts/launch-mcp.mjs" {
  export type LaunchPlan =
    { kind: "local"; entry: string } | { kind: "spawn"; command: string; args: string[] };
  export function readPluginPackageMeta(pluginRoot: string): {
    name: string;
    version: string | undefined;
  };
  export function resolveLaunchPlan(opts: {
    pluginRoot: string;
    argv?: readonly string[];
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    hasLocal?: (pluginRoot: string) => boolean;
    probeGlobal?: (binName: string, env: NodeJS.ProcessEnv) => string | undefined;
  }): LaunchPlan;
}
