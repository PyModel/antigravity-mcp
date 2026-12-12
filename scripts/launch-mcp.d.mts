export interface PackageSpec {
  name: string;
  version: string;
}

export type LaunchPlan =
  | { kind: "local"; entry: string }
  | { kind: "spawn"; command: string; args: string[] }
  | { kind: "install"; meta: PackageSpec };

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

export function runtimeCacheRoot(env?: NodeJS.ProcessEnv): string;

export function managedRuntimeEntry(runtimeDir: string, meta: PackageSpec): string | undefined;

export function pruneManagedRuntimes(root: string, keepVersion: string, now?: number): void;

export type InstallResult = { entry: string } | { entry?: undefined; error: string; code: string };

export function installManagedRuntime(
  meta: PackageSpec,
  opts?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    run?: (
      command: string,
      args: readonly string[],
      options: Record<string, unknown>,
    ) => { status: number | null; signal?: NodeJS.Signals | null; error?: Error };
  },
): InstallResult;

export function resolveLaunchPlan(opts: {
  pluginRoot: string;
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hasLocal?: (pluginRoot: string) => boolean;
  findManaged?: (meta: PackageSpec, env: NodeJS.ProcessEnv) => string | undefined;
  probeGlobal?: (binName: string, env: NodeJS.ProcessEnv) => string | undefined;
}): LaunchPlan;
