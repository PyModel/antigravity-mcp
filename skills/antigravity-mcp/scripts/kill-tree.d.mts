import type { ChildProcess } from "node:child_process";

export declare function resolveWindowsSystemRoot(env?: NodeJS.ProcessEnv): string;
export declare function killChild(
  child: ChildProcess,
  signal?: NodeJS.Signals,
  deps?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    runTaskkill?: (file: string, args: string[]) => number | null;
    killGroup?: (pid: number, signal: NodeJS.Signals) => void;
  },
): boolean;
