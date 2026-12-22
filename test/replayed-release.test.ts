import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PREBUILT_LICENSES, buildPluginRuntime } from "../scripts/build-plugin-runtime.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const wf = (name: string) => readFileSync(path.join(ROOT, ".github/workflows", name), "utf8");
const WF = wf("release.yml");
const temps: string[] = [];
function temp(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-release-")));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** The dedented `run: |` body of the first step with this name inside `job`. */
function stepScript(job: string, name: string): string {
  const jobText =
    new RegExp(`^  ${job}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|$(?![\\s\\S]))`, "m").exec(WF)?.[1] ??
    "";
  const start = jobText.indexOf(`- name: ${name}`);
  if (start < 0) throw new Error(`${job} has no step "${name}"`);
  const body = jobText.slice(jobText.indexOf("run: |\n", start) + "run: |\n".length);
  const lines: string[] = [];
  for (const l of body.split("\n")) {
    if (l.trim() && !l.startsWith("          ")) break;
    lines.push(l.slice(10));
  }
  return lines.join("\n");
}

function runStep(script: string, stubs: Record<string, string>) {
  const dir = temp();
  writeFileSync(path.join(dir, "server.json"), '{"name":"io.github.x/y"}');
  for (const [name, body] of Object.entries({ sleep: "exit 0", curl: "printf 404", ...stubs })) {
    writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`);
    chmodSync(path.join(dir, name), 0o755);
  }
  const r = spawnSync("bash", ["-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${dir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      PACKAGE: "@x/y",
      VERSION: "1.2.3",
      TAG: "v1.2.3",
    },
  });
  const log = path.join(dir, "calls");
  return {
    code: r.status,
    calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
}

const REGISTRY = "Publish to the MCP Registry (GitHub OIDC)";

describe.skipIf(process.platform === "win32")("release.yml waits and retries", () => {
  it("fails, and never publishes, while npm does not serve the version", () => {
    const r = runStep(stepScript("publish", REGISTRY), {
      npm: "exit 1",
      "mcp-publisher": 'echo "$1" >> calls',
    });
    expect(r).toEqual({ code: 1, calls: [] });
  });

  it("retries a registry login that fails once", () => {
    const r = runStep(stepScript("publish", REGISTRY), {
      npm: "echo 1.2.3",
      "mcp-publisher":
        'echo "$1" >> calls; [ "$1" = login ] && [ "$(grep -c login calls)" = 1 ] && exit 1; exit 0',
    });
    expect(r).toEqual({ code: 0, calls: ["login", "login", "publish"] });
  });

  it("retries a registry publish that fails once", () => {
    const r = runStep(stepScript("publish", REGISTRY), {
      npm: "echo 1.2.3",
      "mcp-publisher":
        'echo "$1" >> calls; [ "$1" = publish ] && [ "$(grep -c publish calls)" = 1 ] && exit 1; exit 0',
    });
    expect(r).toEqual({ code: 0, calls: ["login", "publish", "publish"] });
  });

  it("does not start the stable promotion while npm does not serve the version", () => {
    const r = runStep(stepScript("stable-bundle", "Wait until npm serves the release"), {
      npm: "exit 1",
    });
    expect(r.code).toBe(1);
  });
});

describe("repository scripts and workflows", () => {
  it("commitlint runs with a time limit", async () => {
    const seen: { timeout?: number }[] = [];
    vi.doMock("node:child_process", async (orig) => ({
      ...(await orig<typeof import("node:child_process")>()),
      execFileSync: (_f: string, _a: string[], o: { timeout?: number }) => void seen.push(o),
    }));
    vi.resetModules();
    const { defaultLintCommit } = await import(path.join(ROOT, "scripts/check-pr-commits.mjs"));
    defaultLintCommit("fix: x");
    vi.doUnmock("node:child_process");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.timeout).toBeGreaterThan(0);
  });

  it("runAllGuards includes the .gitattributes guard", async () => {
    const { runAllGuards } = await import(path.join(ROOT, "scripts/check-guards.mjs"));
    const root = temp();
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
    for (const f of files.split("\0").filter((x) => x && x !== ".gitattributes")) {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      cpSync(path.join(ROOT, f), path.join(root, f), { verbatimSymlinks: true });
    }
    expect(runAllGuards(root).join("\n")).toContain(".gitattributes: missing");
  }, 60_000);

  it("a finished failed CI or Release run triggers the retry script", () => {
    const text = wf("ci-retry.yml");
    expect(text).toMatch(/workflow_run:\s*\n\s*workflows: \[CI, Release\]/);
    expect(text).toContain("node scripts/retry-starved-runs.mjs");
  });

  it("CI asks for at most one macOS runner per workflow", () => {
    for (const name of ["ci.yml", "release.yml"]) {
      const rows = wf(name)
        .split("\n")
        .filter((l) => /\bos: .*macos-latest/.test(l));
      expect(rows, name).toHaveLength(1);
    }
  });
});

describe("prebuilt runtime licenses", () => {
  it("do not depend on the line endings of the checkout", { timeout: 60_000 }, async () => {
    const lf = readFileSync(path.join(ROOT, "LICENSE"), "utf8").replaceAll("\r\n", "\n");
    const built: string[] = [];
    for (const text of [lf, lf.replaceAll("\n", "\r\n")]) {
      const root = temp();
      for (const f of ["src", "skills", "package.json", "tsconfig.json"])
        cpSync(path.join(ROOT, f), path.join(root, f), { recursive: true });
      symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"), "junction");
      writeFileSync(path.join(root, "LICENSE"), text);
      const outDir = path.join(root, "out");
      await buildPluginRuntime({ root, outDir });
      built.push(readFileSync(path.join(outDir, PREBUILT_LICENSES), "utf8"));
    }
    expect(built[0]).toContain(lf.trim().split("\n")[0]);
    expect(built[1]).toBe(built[0]);
  });
});
