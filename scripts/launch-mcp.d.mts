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
