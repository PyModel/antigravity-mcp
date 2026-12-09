export type LaunchPlan =
  { kind: "local"; entry: string } | { kind: "spawn"; command: string; args: string[] };

export interface SpawnInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export function resolveSpawnInvocation(
  command: string,
  args: readonly string[],
  opts?: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (p: string) => boolean;
  },
): SpawnInvocation;

export function readPluginPackageMeta(pluginRoot: string): {
  name: string;
  version: string | undefined;
  error?: string;
};

export function probeGlobalBinaryVersion(
  binName: string,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number,
): string | undefined;

export function resolveLaunchPlan(opts: {
  pluginRoot: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hasLocal?: (pluginRoot: string) => boolean;
  probeGlobal?: (binName: string, env: NodeJS.ProcessEnv) => string | undefined;
}): LaunchPlan;
