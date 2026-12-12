export const PREBUILT_ENTRY: "index.js";
export const PREBUILT_LICENSES: "THIRD_PARTY_LICENSES.txt";

export interface PrebuiltManifest {
  schema: 1;
  name: string;
  version: string;
  entry: string;
  node: string;
  files: Record<string, { sha256: string; bytes: number }>;
}

export function sha256(body: string | Uint8Array): string;

export function buildPluginRuntime(opts?: { root?: string; outDir?: string }): Promise<{
  manifest: PrebuiltManifest;
  manifestSha256: string;
  outDir: string;
}>;

export function assertReplaceableOutDir(outDir: string, root: string): void;

export function isRepoOrAncestor(
  dir: string,
  root: string,
  p?: typeof import("node:path"),
): boolean;
