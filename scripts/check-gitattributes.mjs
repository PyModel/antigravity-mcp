import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const PREBUILT_GITATTR_PROBES = [
  "plugin-runtime/index.js",
  "plugin-runtime/THIRD_PARTY_LICENSES.txt",
  "plugin-runtime/manifest.json",
  "plugin-runtime/nested/file.js",
];

/** Evaluate the shipped rules with Git, isolated from local overrides and hook environments. */
export function checkGitAttributes(root) {
  const file = path.join(root, ".gitattributes");
  if (!existsSync(file)) {
    return [".gitattributes: missing; add `plugin-runtime/** -text` to keep prebuilt bytes exact"];
  }
  const cwd = mkdtempSync(path.join(os.tmpdir(), "agy-attrs-"));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    );
    env.GIT_ATTR_NOSYSTEM = "1";
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CONFIG_GLOBAL = os.devNull;
    const git = (...args) =>
      execFileSync("git", ["-c", "core.attributesFile=" + os.devNull, ...args], {
        cwd,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    git("init", "-q", "--template=");
    copyFileSync(file, path.join(cwd, ".gitattributes"));
    // check-attr reports both -text and the string text=unset as "unset".
    for (const probe of PREBUILT_GITATTR_PROBES) {
      const filename = path.join(cwd, probe);
      mkdirSync(path.dirname(filename), { recursive: true });
      writeFileSync(filename, "probe\n");
    }
    const exact = new Set();
    for (const entry of git("ls-files", "--others", "--eol", "-z", "--", "plugin-runtime").split(
      "\0",
    )) {
      const [info, name] = entry.split("\t");
      if (info.trimEnd().endsWith("attr/-text")) exact.add(name);
    }
    return PREBUILT_GITATTR_PROBES.filter((probe) => !exact.has(probe)).map(
      (probe) =>
        `.gitattributes: "${probe}" does not resolve to -text; ensure \`plugin-runtime/** -text\` is not overridden`,
    );
  } catch (err) {
    return [`.gitattributes: Git could not verify plugin-runtime checkout rules: ${err.message}`];
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
