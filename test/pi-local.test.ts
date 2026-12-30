import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerLocal } from "../src/pi/local.js";

type Tool = Parameters<Parameters<typeof registerLocal>[0]["registerTool"]>[0];
const tools = new Map<string, Tool>();
registerLocal({
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
});
let root: string;
let cwd: string;
const confirm = vi.fn(async () => true);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "project-tools-"));
  cwd = join(root, "example");
  vi.stubEnv("XDG_CONFIG_HOME", join(root, "config"));
  execFileSync("git", ["init", "-q", cwd]);
  confirm.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  rmSync(root, { force: true, recursive: true });
  vi.unstubAllEnvs();
});

async function call(
  name: string,
  action: string,
  params: Omit<Parameters<Tool["execute"]>[1], "action"> = {},
  hasUI = true,
  signal?: AbortSignal,
) {
  const result = await tools
    .get("project_" + name)!
    .execute("id", { action, ...params }, signal, undefined, { cwd, hasUI, ui: { confirm } });
  return result.content[0]!.text;
}

it("stores user-approved notes by working directory and detects drift", async () => {
  const key = "Design";
  const file = join(cwd, "index.ts");
  writeFileSync(file, "export const value = 1;");
  const entry = { key, text: "Keep the public contract", files: ["index.ts"], phase: "review" };
  expect(await call("notes", "save", entry)).toBe("Saved.");
  expect(confirm).toHaveBeenCalledOnce();
  expect(await call("notes", "health")).toContain("1/128");
  expect(JSON.parse(await call("notes", "search", { query: "PUBLIC" }))).toMatchObject([entry]);
  expect(JSON.parse(await call("notes", "drift"))).toEqual([{ key, checked: 1, changes: [] }]);
  writeFileSync(file, "export const value = 2;");
  expect(await call("notes", "drift", { key })).toContain("changed");
  const original = cwd;
  cwd = root;
  expect(await call("notes", "search")).toBe("[]");
  cwd = original;
  expect(await call("notes", "remove", { key })).toBe("Removed.");
  expect(await call("notes", "search")).toBe("[]");
});

it("fails closed on unconfirmed writes, suspicious paths and stale approvals", async () => {
  const entry = { key: "Feature", text: "Use source samples" };
  await expect(call("notes", "save", entry, false)).rejects.toThrow(/interactive/);
  await expect(call("notes", "save", { ...entry, text: "ghp_" + "a".repeat(32) })).rejects.toThrow(
    /non-secret/,
  );
  writeFileSync(join(root, "outside.ts"), "private");
  symlinkSync(root, join(cwd, "alias"), "dir");
  for (const file of ["../outside.ts", "alias/outside.ts", ".git/config"]) {
    await expect(call("notes", "save", { ...entry, files: [file] })).rejects.toThrow(/regular/);
  }
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(false);
  expect(await call("notes", "save", entry)).toBe("Cancelled.");
  expect(await call("notes", "search")).toBe("[]");
  confirm.mockImplementationOnce(async () => {
    await call("notes", "save", { ...entry, text: "Newer" });
    return true;
  });
  await expect(call("notes", "save", entry)).rejects.toThrow(/changed/);
  expect(await call("notes", "search")).toContain("Newer");
});

it("looks up declarations, calls, impact and file names without indexing ignored files or symlink targets", async () => {
  writeFileSync(
    join(cwd, "sample.ts"),
    "export function run() {\n  return calculate();\n}\nfunction calculate() {return 42;}",
  );
  writeFileSync(join(cwd, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(cwd, "ignored.ts"), "function calculate() {return 43;}");
  writeFileSync(join(root, "another.ts"), "function calculate() {return 44;}");
  symlinkSync(join(root, "another.ts"), join(cwd, "link.ts"));
  const args = { query: "calculate" };
  expect(await call("symbols", "files", { query: "sample" })).toBe("sample.ts");
  expect(await call("symbols", "status")).toContain("2 source");
  expect(await call("symbols", "callers", args)).toContain("sample.ts:2 run -> calculate");
  expect(await call("symbols", "callees", { query: "run" })).toContain("run -> calculate");
  expect(await call("symbols", "search", args)).toContain("sample.ts:4");
  expect(await call("symbols", "impact", args)).toContain("sample.ts:2");
  const source = await call("symbols", "source", args);
  expect(source).toContain("return 42");
  expect(source).not.toMatch(/return 4[34]/);
  expect(await call("symbols", "source", { ...args, file: "other/" })).not.toContain("return 42");
  await expect(call("symbols", "search", args, true, AbortSignal.abort())).rejects.toThrow();
});

it("reads bounded Git history and redacts output", async () => {
  function git(...args: string[]) {
    execFileSync("git", args, { cwd });
  }
  writeFileSync(join(cwd, "file.txt"), "before\n");
  git("add", "file.txt");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "Sample",
  );
  expect(await call("history", "log")).toContain("Sample");
  expect(await call("history", "branch")).toBeTruthy();
  writeFileSync(join(cwd, "file.txt"), "after\n");
  git("add", "file.txt");
  writeFileSync(join(cwd, "file.txt"), "ghp_" + "a".repeat(30) + "\n");
  expect(await call("history", "status")).toContain("MM file.txt");
  expect(await call("history", "staged")).toContain("+after");
  writeFileSync(join(cwd, "context.txt"), "unchanged context\nold\n");
  git("add", "context.txt");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "Context",
  );
  writeFileSync(join(cwd, "context.txt"), "unchanged context\nreplacement\n");
  const changes = await call("history", "changes");
  expect(changes).toContain("+replacement");
  expect(changes).not.toContain("unchanged context");
  const diff = await call("history", "diff");
  expect(diff).toContain("unchanged context");
  expect(diff).toContain("[redacted");
  expect(diff).not.toContain("ghp_");
  await expect(call("history", "--help")).rejects.toThrow("Invalid project action");
});

it("resolves relative imports, re-exports, reverse edges and cycles once", async () => {
  writeFileSync(
    join(cwd, "core.ts"),
    "import './wrapper.js';\nexport const core = 1;\nexport class User {}",
  );
  writeFileSync(join(cwd, "wrapper.ts"), "export {core} from './core';");
  writeFileSync(join(cwd, "app.js"), "const api = require('./wrapper.js');");
  writeFileSync(join(cwd, "spec.mts"), "await import('./app.js');");
  writeFileSync(
    join(cwd, "ignored.ts"),
    "// import './core'\n/* require('./core') */\nconst example = \"import './core'\";",
  );
  const inspect = async (action: string, file: string) =>
    JSON.parse(await call("symbols", action, { file }));
  expect(await inspect("outline", "core.ts")).toMatchObject({
    declarations: [
      { line: 2, name: "core" },
      { line: 3, name: "User" },
    ],
  });
  expect(await inspect("dependencies", "core.ts")).toMatchObject({
    matches: ["wrapper.ts"],
    partial: false,
  });
  expect(await inspect("dependents", "core.ts")).toMatchObject({
    matches: ["wrapper.ts"],
    partial: false,
  });
  expect(await inspect("affected", "core.ts")).toMatchObject({
    matches: ["wrapper.ts", "app.js", "spec.mts"],
    partial: false,
  });
});

it("limits graph scans and excludes aliases and outside paths", async () => {
  writeFileSync(join(root, "other.ts"), "export const external = true;");
  symlinkSync(join(root, "other.ts"), join(cwd, "link.ts"));
  writeFileSync(join(cwd, "bad.ts"), Buffer.alloc(512 * 1024 + 1, 32));
  writeFileSync(join(cwd, "sample.ts"), "import './link';\nimport '../other';\nimport './bad';");
  for (const file of ["link.ts", "../other.ts", "bad.ts", "missing.ts", "sample"]) {
    await expect(call("symbols", "outline", { file })).rejects.toThrow();
  }
  expect(JSON.parse(await call("symbols", "dependencies", { file: "sample.ts" }))).toMatchObject({
    matches: [],
    partial: true,
  });
  for (let n = 0; n < 105; n++)
    writeFileSync(join(cwd, "module" + n + ".ts"), "import './sample';");
  const impacted = JSON.parse(await call("symbols", "affected", { file: "sample.ts" }));
  expect(impacted.matches).toHaveLength(100);
  expect(impacted.partial).toBe(true);
});

it("resolves local Python imports and package initializers", async () => {
  writeFileSync(join(cwd, "base.py"), "def load(): pass");
  writeFileSync(join(cwd, "tool.py"), "from .base import load");
  mkdirSync(join(cwd, "pkg"));
  writeFileSync(join(cwd, "pkg", "__init__.py"), "");
  writeFileSync(join(cwd, "main.py"), "import tool as cmd, pkg");
  expect(JSON.parse(await call("symbols", "dependencies", { file: "main.py" })).matches).toEqual([
    "tool.py",
    "pkg/__init__.py",
  ]);
  expect(JSON.parse(await call("symbols", "affected", { file: "base.py" })).matches).toEqual([
    "tool.py",
    "main.py",
  ]);
});
