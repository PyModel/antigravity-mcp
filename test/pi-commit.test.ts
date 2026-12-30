import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { registerCommit } from "../src/pi/commit.js";

type Tool = Parameters<Parameters<typeof registerCommit>[0]["registerTool"]>[0];
let cwd: string;
const confirm = vi.fn(async (_title: string, _message: string) => true);
const editor = vi.fn(async (_title: string, initial?: string) => initial);
const trusted = vi.fn(() => true);

function git(...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trimEnd();
}
function load() {
  let tool: Tool | undefined;
  registerCommit({
    registerTool(t) {
      tool = t;
    },
  });
  return tool;
}
function run(hasUI = true, signal?: AbortSignal) {
  return load()!.execute("id", { subject: "fix: draft", body: "One change." }, signal, undefined, {
    cwd,
    hasUI,
    isProjectTrusted: trusted,
    ui: { editor, confirm },
  });
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "pi-staged-"));
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) vi.stubEnv(k, undefined);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(cwd, "empty"));
  vi.stubEnv("PI_AGY_COMMIT", "1");
  init();
  confirm.mockReset().mockResolvedValue(true);
  trusted.mockReset().mockReturnValue(true);
  editor.mockClear();
});

function init(...args: string[]) {
  git("init", "-q", "-b", "topic", ...args);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@example.invalid");
  git("config", "core.hooksPath", join(cwd, "hooks"));
  git("commit", "--allow-empty", "-qm", "Base");
  writeFileSync(join(cwd, "sample"), "staged\n");
  git("add", "sample");
  writeFileSync(join(cwd, "sample"), "working\n");
}
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { force: true, recursive: true });
});

it("shows the approved staged content, preserves working changes and uses the edited message", async () => {
  const tree = git("write-tree");
  editor.mockResolvedValueOnce("fix: reviewed\n\nApproved body.");
  await run();
  expect(editor).toHaveBeenCalledWith("Edit commit message", "fix: draft\n\nOne change.");
  const preview = confirm.mock.calls[0]![1];
  for (const value of [tree, cwd, "topic", "sample", "hooks", "signing", "Approved body."])
    expect(preview).toContain(value);
  expect(git("show", "HEAD:sample")).toBe("staged");
  expect(git("log", "-1", "--format=%B")).toBe("fix: reviewed\n\nApproved body.");
  expect(git("diff")).toContain("+working");
});
it("requires opt-in, project trust, interaction and approval", async () => {
  const head = git("rev-parse", "HEAD");
  vi.stubEnv("PI_AGY_COMMIT", undefined);
  expect(load()).toBeUndefined();
  vi.stubEnv("PI_AGY_COMMIT", "1");
  trusted.mockReturnValueOnce(false);
  await expect(run()).rejects.toThrow(/trusted/);
  await expect(run(false)).rejects.toThrow(/interactive/);
  await expect(run(true, AbortSignal.abort())).rejects.toThrow();
  editor.mockResolvedValueOnce(undefined);
  await run();
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(false);
  await run();
  expect(git("rev-parse", "HEAD")).toBe(head);
});
it.each(["branch", "tree", "head"])(
  "rejects a changed %s after the confirmation",
  async (change) => {
    confirm.mockImplementationOnce(async () => {
      if (change === "branch") git("switch", "-q", "-c", "elsewhere");
      if (change === "tree") git("add", "sample");
      if (change === "head") {
        git("commit", "--allow-empty", "--only", "-qm", "Other");
      }
      return true;
    });
    await expect(run()).rejects.toThrow(/changed/);
    expect(git("log", "-1", "--format=%s")).not.toContain("draft");
  },
);
it("honors hooks and reports a rejected commit", async () => {
  const head = git("rev-parse", "HEAD");
  mkdirSync(join(cwd, "hooks"));
  writeFileSync(join(cwd, "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await expect(run()).rejects.toThrow(/failed/);
  expect(git("rev-parse", "HEAD")).toBe(head);
});

function hook(script: string) {
  mkdirSync(join(cwd, "hooks"));
  writeFileSync(join(cwd, "hooks", "pre-commit"), "#!/bin/sh\nset -e\n" + script + "\n", {
    mode: 0o700,
  });
}

it("uses the approved index while another Git client stages the same file", async () => {
  hook(
    'test "$(git branch --show-current)" = topic\n(unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR; git add sample)',
  );
  await run();
  expect(git("show", "HEAD:sample")).toBe("staged");
  expect(git("show", ":sample")).toBe("working");
  expect(git("diff", "--cached")).toContain("+working");
});
it("refuses to replace concurrent staging with hook changes", async () => {
  const head = git("rev-parse", "HEAD");
  hook(
    "git add sample\n(unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR; git add sample)",
  );
  await expect(run()).rejects.toThrow(/failed/);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("show", ":sample")).toBe("working");
  git("add", "sample");
});

it("does not publish on a replacement branch", async () => {
  const original = git("rev-parse", "HEAD");
  git("branch", "elsewhere");
  hook(
    "(unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR; git symbolic-ref HEAD refs/heads/elsewhere)",
  );
  await expect(run()).rejects.toThrow(/failed/);
  expect(git("rev-parse", "elsewhere")).toBe(original);
  expect(git("rev-parse", "topic")).toBe(original);
});
it("preserves the named branch for hooks and carries approved hook edits into the index", async () => {
  hook('test "$(git symbolic-ref HEAD)" = refs/heads/topic\ngit add sample');
  await run();
  expect(git("show", "HEAD:sample")).toBe("working");
  expect(git("diff", "--cached")).toBe("");
});

it("exposes packed and loose refs to hooks without publishing hook ref writes", async () => {
  const base = git("rev-parse", "HEAD");
  git("branch", "base");
  git("tag", "start");
  git("pack-refs", "--all");
  git("update-ref", "refs/remotes/origin/main", base);
  hook(`for ref in refs/heads/base refs/tags/start refs/remotes/origin/main; do
  test "$(git rev-parse --verify "$ref")" = "${base}"
done
git branch -D base`);
  await run();
  expect(git("rev-parse", "refs/heads/base")).toBe(base);
  expect(git("show", "HEAD:sample")).toBe("staged");
});

it("preserves the symbolic remote default branch for hooks", async () => {
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  hook('test "$(git symbolic-ref refs/remotes/origin/HEAD)" = refs/remotes/origin/main');
  await run();
  expect(git("show", "HEAD:sample")).toBe("staged");
});

it("respects local excludes and attributes when hooks stage files", async () => {
  const info = join(cwd, ".git", "info");
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, "exclude"), "hooks/\nlocal-only\n");
  writeFileSync(join(info, "attributes"), "sample text eol=lf\n");
  writeFileSync(join(cwd, "local-only"), "local");
  writeFileSync(join(cwd, "sample"), "formatted\r\nsecond\r\n");
  hook("git add -A");
  await run();
  expect(git("ls-tree", "-r", "--name-only", "HEAD")).toBe("sample");
  expect(git("ls-files")).toBe("sample");
  expect(git("show", "HEAD:sample")).toBe("formatted\nsecond");
});

it("uses the repository object format for SHA-256 commits", async () => {
  const original = cwd;
  try {
    cwd = join(original, "sha256");
    mkdirSync(cwd);
    init("--object-format=sha256");
    const parent = git("rev-parse", "HEAD");
    await run();
    expect(git("rev-parse", "HEAD^")).toBe(parent);
    expect(git("rev-parse", "HEAD")).toHaveLength(64);
    expect(git("show", "HEAD:sample")).toBe("staged");
  } finally {
    cwd = original;
  }
});

it.each(["--sparse-index", "--no-sparse-index"])(
  "keeps excluded tracked files when a hook stages a sparse checkout (%s)",
  async (mode) => {
    for (const folder of ["inside", "outside"]) {
      mkdirSync(join(cwd, folder));
      writeFileSync(join(cwd, folder, "data"), folder);
      git("add", folder);
    }
    writeFileSync(join(cwd, ".gitignore"), "hooks/\n");
    git("add", ".gitignore");
    git("commit", "-qm", "Folders");
    git("sparse-checkout", "set", "--cone", mode, "inside");
    git("add", "sample");
    writeFileSync(join(cwd, "inside", "data"), "formatted");
    hook("git add -A");
    await run();
    expect(git("show", "HEAD:inside/data")).toBe("formatted");
    expect(git("ls-files", "-t", "outside/data")).toBe("S outside/data");
    expect(git("show", "HEAD:outside/data")).toBe("outside");
    expect(git("show", ":outside/data")).toBe("outside");
  },
);

it("publishes a readable index when hooks edit a split index", async () => {
  git("config", "core.splitIndex", "true");
  git("update-index", "--split-index");
  hook("git add sample");
  await run();
  expect(git("show", ":sample")).toBe("working");
  expect(git("diff", "--cached")).toBe("");
});

function conditionalConfig(contents: string) {
  const dir = realpathSync(join(cwd, ".git"));
  const file = join(dir, "identity");
  writeFileSync(file, contents);
  git("config", `includeIf.gitdir:${dir}.path`, file);
}

it("preserves the identity and hook settings selected by an exact gitdir rule", async () => {
  conditionalConfig("[user]\nname = Project Author\n[project]\nmode = strict\n");
  expect(git("config", "user.name")).toBe("Project Author");
  hook('test "$(git config project.mode)" = strict');
  await run();
  expect(git("show", "-s", "--format=%an")).toBe("Project Author");
});

it("never commits unsigned when a gitdir rule requires a signature", async () => {
  const parent = git("rev-parse", "HEAD");
  conditionalConfig("[commit]\ngpgsign = true\n[gpg]\nprogram = /bin/false\n");
  expect(git("config", "--bool", "commit.gpgsign")).toBe("true");
  await expect(run()).rejects.toThrow(/failed/);
  expect(git("rev-parse", "HEAD")).toBe(parent);
});

it("rejects a configuration rule active only in the private directory", async () => {
  const parent = git("rev-parse", "HEAD");
  const dir = realpathSync(join(cwd, ".git"));
  const other = join(dir, "other");
  writeFileSync(other, "[user]\nname = Other\n");
  git("config", `includeIf.gitdir:${dir}/pi-approved-*.path`, other);
  expect(git("config", "user.name")).toBe("Fixture");
  await expect(run()).rejects.toThrow(/failed/);
  expect(git("rev-parse", "HEAD")).toBe(parent);
});

it("leaves automatic maintenance to the repository with the full reflogs", async () => {
  const trace = join(cwd, ".git", "trace");
  git("config", "maintenance.auto", "true");
  git("config", "gc.auto", "1");
  vi.stubEnv("GIT_TRACE2_EVENT", trace);
  await run();
  const events = readFileSync(trace, "utf8");
  expect(events).toMatch(/"event":"cmd_name".*"name":"commit"/);
  expect(events).not.toMatch(/"(maintenance|gc)".*"--auto"/);
  expect(git("config", "gc.auto")).toBe("1");
  expect(git("config", "maintenance.auto")).toBe("true");
});
