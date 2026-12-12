import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const MAX_LINES = 1000;
const WARN_LINES = 920;
const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
// plugin-runtime/ holds the generated bundle that release.yml commits to `stable` only.
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", "plugin-runtime"]);

const isCode = (name) => EXTENSIONS.has(path.extname(name));

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.isFile() && isCode(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Every code file in the repository: tracked or new, never gitignored, tests included. */
function listCodeFiles(root) {
  try {
    const raw = execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 },
    );
    return raw
      .split("\0")
      .filter((rel) => rel && isCode(rel) && !SKIP_DIRS.has(rel.split("/")[0]))
      .map((rel) => path.join(root, rel))
      .filter((full) => existsSync(full) && lstatSync(full).isFile());
  } catch {
    return walk(root); // Not a git checkout.
  }
}

const violations = [];
const warnings = [];
const files = listCodeFiles(ROOT);
for (const file of files) {
  const content = readFileSync(file, "utf8");
  const lines =
    content.length === 0 ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
  if (lines > MAX_LINES) {
    violations.push({ file: path.relative(ROOT, file), lines });
  } else if (lines > WARN_LINES) {
    warnings.push({ file: path.relative(ROOT, file), lines });
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`${v.file}: ${v.lines} lines exceeds the ${MAX_LINES}-line limit.`);
  }
  process.exit(1);
}

for (const w of warnings) {
  console.warn(
    `warning: ${w.file}: ${w.lines}/${MAX_LINES} lines (above ${WARN_LINES}; split along a seam before adding more code).`,
  );
}

console.log(`File length check passed (${files.length} files, all <= ${MAX_LINES} lines).`);
