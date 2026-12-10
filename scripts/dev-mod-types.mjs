#!/usr/bin/env node
/**
 * Local dev aid: makes `claude-code` and `claude-code/testing` resolvable for
 * editors and language servers that do not read the mod's own tsconfig files.
 *
 * The engine writes the declarations it type-checks the mod against into
 * `.claude-plugin/types` (gitignored) when a session loads this plugin from the
 * folder. Tools that resolve modules through `node_modules` alone cannot see
 * them, so this writes a tiny untracked package that points at that file.
 *
 * Nothing here is committed or published: the shim lives inside `node_modules`
 * and disappears on `npm ci`. Run it after a session has loaded the plugin:
 *
 *   claude --plugin-dir .      # once, to generate the declarations
 *   node scripts/dev-mod-types.mjs
 */
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const DECLARATIONS = path.join(REPO_ROOT, ".claude-plugin/types/claude-code/index.d.ts");

if (!existsSync(DECLARATIONS)) {
  console.error(
    "The engine's declarations are absent. Load the plugin once (`claude --plugin-dir .`) " +
      "so it writes .claude-plugin/types, then run this again.",
  );
  process.exit(1);
}

const require = createRequire(import.meta.url);
let nodeModules;
try {
  nodeModules = path.dirname(path.dirname(require.resolve("typescript/package.json")));
} catch {
  console.error("The `typescript` package is not installed; run `npm ci` first.");
  process.exit(1);
}

const target = path.join(nodeModules, "claude-code");
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
symlinkSync(DECLARATIONS, path.join(target, "index.d.ts"));
writeFileSync(
  path.join(target, "package.json"),
  `${JSON.stringify(
    {
      name: "claude-code",
      version: "0.0.0-local-types-shim",
      private: true,
      description:
        "Local, untracked shim so editors resolve the Claude Code mod declarations. Not published, not committed.",
      types: "index.d.ts",
      exports: {
        ".": { types: "./index.d.ts" },
        "./testing": { types: "./index.d.ts" },
        "./shader": { types: "./index.d.ts" },
      },
    },
    null,
    2,
  )}\n`,
);
console.log(`Wrote the local types shim at ${target} -> ${DECLARATIONS}`);
