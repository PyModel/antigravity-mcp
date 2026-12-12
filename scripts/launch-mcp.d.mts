export interface PackageSpec {
  name: string;
  version: string;
}

export type LaunchPlan =
  | { kind: "local"; source: "dist" | "prebuilt" | "managed"; entry: string }
  | { kind: "spawn"; source: "global"; command: string; args: string[] }
  | { kind: "install"; meta: PackageSpec };

export type PrebuiltResult = { entry: string } | { entry?: undefined; error: string; code: string };

export const PREBUILT_DIR: "plugin-runtime";
export const PREBUILT_MANIFEST: "manifest.json";

/** Undefined when the plugin has no `plugin-runtime/`; never an entry unless every hash matches. */
export function verifyPrebuiltRuntime(
  pluginRoot: string,
  meta: PackageSpec,
): PrebuiltResult | undefined;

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
  findPrebuilt?: (pluginRoot: string, meta: PackageSpec) => PrebuiltResult | undefined;
  findManaged?: (meta: PackageSpec, env: NodeJS.ProcessEnv) => string | undefined;
  probeGlobal?: (binName: string, env: NodeJS.ProcessEnv) => string | undefined;
  reportFault?: (message: string, code: string, meta: PackageSpec, env: NodeJS.ProcessEnv) => void;
}): LaunchPlan;

export function relayChildExit(
  result: { code: number | null; signal: NodeJS.Signals | null },
  deps?: {
    exit?: (code: number) => void;
    reraise?: (signal: NodeJS.Signals) => void;
    onFailure?: (code: number) => void;
  },
): void;

export function forwardSignalToChild(
  child: {
    pid?: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: (signal?: NodeJS.Signals) => boolean;
  },
  signal: NodeJS.Signals,
  deps?: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    runTaskkill?: (file: string, args: string[]) => number | null;
  },
): void;
