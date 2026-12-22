export const DEFAULT_CONFIG: string;
export const MINOR_CONFIG: string;
export const LARGE_FIX_SET: number;
export function chooseReleaseConfig(messages: readonly string[]): string;
export function messagesSinceLastRelease(root: string): string[];
