import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const MAX_LINES = 1000;
const DIRS = ["src", "scripts", "skills", "hooks"];
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

const violations = [];
let checked = 0;
for (const relDir of DIRS) {
  for (const file of walk(path.join(ROOT, relDir))) {
    checked++;
    const content = readFileSync(file, "utf8");
    const lines =
      content.length === 0 ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    if (lines > MAX_LINES) {
      violations.push({ file: path.relative(ROOT, file), lines });
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`${v.file}: ${v.lines} lines exceeds the ${MAX_LINES}-line limit.`);
  }
  process.exit(1);
}

console.log(`File length check passed (${checked} files, all <= ${MAX_LINES} lines).`);
