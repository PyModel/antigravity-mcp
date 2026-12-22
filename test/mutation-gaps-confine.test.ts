// Closes mutation gaps in src/confine.ts: the write profile's reference_dirs rules, the
// default writable set, strict mode, and what the probe accepts as proof.
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGY_STATE_DIR,
  agyStateRoots,
  classifyWriteTargets,
  confinedRoots,
  isStrictlyInside,
  probeConfinement,
  rootInsideState,
  sandboxConfinement,
  unavailableConfinement,
} from "../src/confine.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (cmd: { file: string; args: string[] }) =>
  new Promise<{ code: number; stdout: string }>((resolve) =>
    execFile(cmd.file, cmd.args, (err, stdout) =>
      resolve({
        code: err ? Number(err.code ?? 1) : 0,
        stdout: String(stdout),
      }),
    ),
  );
const CAN_SANDBOX =
  process.platform === "darwin" &&
  spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"])
    .status === 0;

/** Values of the `-D PREFIX_<n>=value` parameters, in order. */
const params = (args: string[], prefix: string) =>
  args.flatMap((a) =>
    new RegExp(`^${prefix}_\\d+=`).test(a) ? [a.slice(a.indexOf("=") + 1)] : [],
  );
const profileOf = (args: string[]) => args[args.indexOf("-p") + 1]!;

describe("what a confined run may write by default", () => {
  it("is agy's own state directory and temp, never the home directory", () => {
    expect(AGY_STATE_DIR).toBe(path.join(homedir(), ".gemini"));
    expect(agyStateRoots()).toEqual(confinedRoots([path.join(homedir(), ".gemini")]));
    const want = confinedRoots([path.join(homedir(), ".gemini"), tmpdir(), "/tmp"]);
    const write = sandboxConfinement().wrapWrite!("agy", [], {
      scope: "workspace",
      allowedDirs: ["/repo"],
      allowedFiles: [],
    });
    expect(params(write.args, "BASE_WRITABLE")).toEqual(want);
    const strict = sandboxConfinement().wrap("agy", [], ["/repo"], { mode: "strict" });
    expect(params(strict.args, "WRITABLE")).toEqual(want);
  });
});

describe("probeConfinement", () => {
  const refuse = (err: Record<string, unknown>) => async (_file: string, args: string[]) => {
    if (args.includes("/usr/bin/touch")) throw Object.assign(new Error("refused"), err);
  };

  it("tries and reports the configured mode, so status never says workspace for a strict policy", async () => {
    const c = await probeConfinement("darwin", refuse({ code: 1 }), "strict");
    expect(c).toMatchObject({ available: true, mode: "strict" });
    expect(profileOf(c.wrap("agy", [], ["/repo"]).args)).toContain("\n(deny file-write*)\n");
  });

  it("still carves agy's state out of a root that contains it", async () => {
    const c = await probeConfinement("darwin", refuse({ code: 1 }));
    expect(params(c.wrap("agy", [], [homedir()]).args, "CARVE")).toContain(AGY_STATE_DIR);
  });

  it("touches a file inside the root it confined", async () => {
    const touched: { target: string; roots: string[] }[] = [];
    await probeConfinement("darwin", async (_file, args) => {
      if (!args.includes("/usr/bin/touch")) return;
      touched.push({ target: args.at(-1)!, roots: params(args, "ROOT") });
      throw Object.assign(new Error("refused"), { code: 1 });
    });
    expect(touched).toHaveLength(1);
    expect(touched[0]!.roots).toContain(path.dirname(touched[0]!.target));
  });

  it.each([
    ["sandbox-exec's own failure", { code: 65 }],
    ["a missing binary", { code: "ENOENT" }],
    ["a kill", { code: 1, killed: true }],
    ["a signal", { code: 1, signal: "SIGTERM" }],
  ])("does not take %s for a refused write", async (_what, err) => {
    expect((await probeConfinement("darwin", refuse(err))).available).toBe(false);
  });

  it("is unavailable when even a harmless command cannot run, as in a nested sandbox", async () => {
    const c = await probeConfinement("darwin", async () => {
      throw Object.assign(new Error("sandbox_apply: Operation not permitted"), { code: 71 });
    });
    expect(c.available).toBe(false);
    expect(c.reason).toContain("Operation not permitted");
  });

  it("is unavailable when the file exists although touch failed, and cleans up", async () => {
    let target = "";
    const c = await probeConfinement("darwin", async (_file, args) => {
      if (!args.includes("/usr/bin/touch")) return;
      target = args.at(-1)!;
      writeFileSync(target, "");
      throw Object.assign(new Error("refused"), { code: 1 });
    });
    expect(c.available).toBe(false);
    expect(existsSync(path.dirname(target))).toBe(false);
  });
});

describe("fail-closed guards", () => {
  it("refuses to build a profile that confines nothing or allows nothing", () => {
    const c = sandboxConfinement();
    expect(() => c.wrap("agy", [], [])).toThrow(/at least one root/);
    expect(() =>
      c.wrapWrite!("agy", [], {
        scope: "paths",
        allowedDirs: [],
        allowedFiles: [],
      }),
    ).toThrow(/at least one allowed target/);
  });

  it("never runs a command through an unavailable confinement", () => {
    const c = unavailableConfinement("nested sandbox");
    expect(() => c.wrap("agy", [], ["/repo"])).toThrow(/read-only confinement.*nested sandbox/);
    expect(() =>
      c.wrapWrite!("agy", [], {
        scope: "paths",
        allowedDirs: ["/repo"],
        allowedFiles: [],
      }),
    ).toThrow(/write confinement.*nested sandbox/);
  });

  it("treats one root inside agy's state as enough to be unconfinable", () => {
    expect(rootInsideState(["/repo", "/home/u/.gemini"], ["/home/u/.gemini"])).toBe(true);
    expect(isStrictlyInside("/home/u", "/home/u/.gemini")).toBe(false);
  });
});

describe("classifyWriteTargets", () => {
  it("grants a subtree only for a directory, and one literal file otherwise", () => {
    const base = tempDir("agy-classify-");
    const dir = path.join(base, "dir");
    const file = path.join(base, "file.txt");
    const missing = path.join(base, "new.txt");
    mkdirSync(dir);
    writeFileSync(file, "x");
    expect(classifyWriteTargets([dir, file, missing, `${base}/later/`])).toEqual({
      dirs: [dir, path.join(base, "later")],
      files: [file, missing],
    });
  });
});

describe("denial tags on read-only runs", () => {
  it("tags every deny rule and defines the parameter", () => {
    const { args } = sandboxConfinement().wrap("agy", [], ["/a/repo"], {
      denialTag: "agy_sb_t1",
    });
    expect(args).toContain("DENIAL_TAG=agy_sb_t1");
    const denies = profileOf(args)
      .split("\n")
      .filter((l) => l.startsWith("(deny"));
    expect(denies.length).toBeGreaterThan(0);
    for (const line of denies) expect(line).toContain('(with message (param "DENIAL_TAG"))');
  });

  it("drops a tag that is not in the expected form", () => {
    const { args } = sandboxConfinement().wrap("agy", [], ["/a/repo"], {
      denialTag: 'x")',
    });
    expect(args.join("\n")).not.toContain("DENIAL_TAG");
  });
});

describe.runIf(CAN_SANDBOX)("the real macOS sandbox", () => {
  it("keeps reference_dirs read-only against writes and renames while the workspace stays writable", async () => {
    const base = tempDir("agy-ref-");
    const ws = path.join(base, "ws");
    const outside = path.join(base, "shared", "briefs");
    const nested = path.join(ws, "docs", "briefs");
    for (const d of [outside, nested]) mkdirSync(d, { recursive: true });
    const link = path.join(base, "briefs-link");
    symlinkSync(outside, link);
    const script = [
      `echo ok > "${ws}/ok"`,
      `echo bad > "${outside}/x"`,
      `echo bad > "${nested}/x"`,
      `mv "${base}/shared" "${base}/moved"`,
      `mv "${ws}/docs" "${ws}/moved"`,
      "echo RAN_OK",
    ].join("; ");
    const res = await run(
      sandboxConfinement().wrapWrite!("/bin/sh", ["-c", script], {
        scope: "workspace",
        allowedDirs: [ws],
        allowedFiles: [],
        readonlyDirs: [link, nested],
      }),
    );
    // Without this control a profile sandbox-exec rejects would look like perfect denial.
    expect(res.stdout).toContain("RAN_OK");
    expect(existsSync(path.join(ws, "ok"))).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(nested)).toEqual([]);
    expect(existsSync(path.join(base, "moved"))).toBe(false);
    expect(existsSync(path.join(ws, "moved"))).toBe(false);
  });

  it("keeps agy's state writable inside a reference dir that contains it", async () => {
    const base = tempDir("agy-ref-state-");
    const ws = path.join(base, "ws");
    const home = path.join(base, "home");
    const state = path.join(home, ".gemini");
    for (const d of [ws, state]) mkdirSync(d, { recursive: true });
    const script = `echo ok > "${state}/ok"; echo bad > "${home}/bad"; echo RAN_OK`;
    const res = await run(
      sandboxConfinement([state]).wrapWrite!("/bin/sh", ["-c", script], {
        scope: "workspace",
        allowedDirs: [ws],
        allowedFiles: [],
        readonlyDirs: [home],
      }),
    );
    expect(res.stdout).toContain("RAN_OK");
    expect(existsSync(path.join(state, "ok"))).toBe(true);
    expect(existsSync(path.join(home, "bad"))).toBe(false);
  });

  it("limits a run with write_paths to them, even when the workspace is under temp", async () => {
    const root = path.join(tempDir("agy-paths-"), "ws");
    mkdirSync(path.join(root, "out"), { recursive: true });
    const script = [
      `echo ok > "${root}/out/ok"`,
      `echo bad > "${root}/bad"`,
      `mv "${root}" "${root}-moved"`,
      "echo RAN_OK",
    ].join("; ");
    const res = await run(
      sandboxConfinement().wrapWrite!("/bin/sh", ["-c", script], {
        scope: "paths",
        allowedDirs: [path.join(root, "out")],
        allowedFiles: [],
        denyRoots: [root],
      }),
    );
    expect(res.stdout).toContain("RAN_OK");
    expect(existsSync(path.join(root, "out", "ok"))).toBe(true);
    expect(existsSync(path.join(root, "bad"))).toBe(false);
  });

  it("stops a rename of the real parent when the root was given through a symlink", async () => {
    const base = tempDir("agy-link-root-");
    mkdirSync(path.join(base, "parent", "repo"), { recursive: true });
    const link = path.join(base, "link");
    symlinkSync(path.join(base, "parent", "repo"), link);
    const script = `mv "${base}/parent" "${base}/moved"; echo RAN_OK`;
    const res = await run(sandboxConfinement().wrap("/bin/sh", ["-c", script], [link]));
    expect(res.stdout).toContain("RAN_OK");
    expect(existsSync(path.join(base, "moved"))).toBe(false);
  });

  it("strict read-only mode protects a root that lies inside a writable temp dir", async () => {
    const base = tempDir("agy-strict-tmp-");
    const root = path.join(base, "parent", "repo");
    mkdirSync(root, { recursive: true });
    const script = [
      `echo ok > "${base}/free"`,
      `echo bad > "${root}/bad"`,
      `mv "${base}/parent" "${base}/moved"`,
      "echo RAN_OK",
    ].join("; ");
    const c = sandboxConfinement([], { mode: "strict", writableDirs: [base] });
    const res = await run(c.wrap("/bin/sh", ["-c", script], [root]));
    expect(res.stdout).toContain("RAN_OK");
    expect(existsSync(path.join(base, "free"))).toBe(true);
    expect(existsSync(path.join(root, "bad"))).toBe(false);
    expect(existsSync(path.join(base, "moved"))).toBe(false);
  });

  it("opens the listed devices only, not all of /dev or a path that looks like a terminal", async () => {
    const base = tempDir("agy-dev-");
    const root = path.join(base, "repo");
    const lookalike = path.join(base, "dev", "ttys001");
    for (const d of [root, lookalike]) mkdirSync(d, { recursive: true });
    const script = [
      "echo x > /dev/null && echo NULL_OPEN",
      "echo x > /dev/random && echo RANDOM_OPEN",
      `echo bad > "${lookalike}/x"`,
      "echo RAN_OK",
    ].join("; ");
    const c = sandboxConfinement([], { mode: "strict", writableDirs: [] });
    const res = await run(c.wrap("/bin/sh", ["-c", script], [root]));
    expect(res.stdout).toContain("NULL_OPEN");
    expect(res.stdout).toContain("RAN_OK");
    expect(res.stdout).not.toContain("RANDOM_OPEN");
    expect(readdirSync(lookalike)).toEqual([]);
  });

  it("accepts a tagged read-only profile", async () => {
    const root = tempDir("agy-tagged-");
    const cmd = sandboxConfinement().wrap("/usr/bin/true", [], [root], {
      denialTag: "agy_sb_t2",
    });
    expect((await run(cmd)).code).toBe(0);
  });
});
