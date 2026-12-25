import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SANDBOX_EXEC,
  sandboxConfinement,
  unavailableConfinement,
  type Confinement,
} from "../src/confine.js";
import type { DelegationRequest } from "../src/delegation-types.js";
import { fakeAgy, fixtureGit, makeDelegator, toolNamed } from "./support.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs a write delegation whose every turn hits agy's print timeout, and records the launches. */
async function timedOutWrite(
  policy: "off" | "auto" | "require" | "strict",
  confinement: Confinement,
  request: Partial<DelegationRequest> = {},
) {
  const agy = fakeAgy({
    stdout: `${JSON.stringify({
      event: "result",
      result: {
        conversation_id: "sess-wrap",
        status: "ERROR",
        response: "Finished half of the edits.",
        error: "print timeout after 1m30s with the turn still in progress",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        finished_reason: "print_timeout",
      },
    })}\n`,
    exitCode: 3,
  });
  const launches: string[][] = [];
  const { delegator } = makeDelegator({
    spawn: (file, args, opts) => {
      launches.push([file, ...args]);
      return agy.spawn(file, args, opts);
    },
    cfg: { readOnlyEnforcement: policy, wrapUpSec: 30 },
    confinement,
  });
  cleanups.push(() => delegator.shutdown());
  const cwd = tempDir("agy-wrap-cwd-");
  const out = await delegator.run({
    tool: toolNamed("delegate"),
    args: { prompt: "edit files", cwd },
    cwd,
    timeoutSec: 120,
    write: true,
    ...request,
  });
  return { out, launches };
}

describe("soft-deadline wrap-up of a write run", () => {
  it.each(["require", "strict"] as const)(
    "is skipped when %s enforcement cannot confine it, and the finished work is kept",
    async (policy) => {
      const { out, launches } = await timedOutWrite(
        policy,
        unavailableConfinement("nested sandbox"),
      );
      expect(launches).toHaveLength(1);
      expect(out).toMatchObject({
        timedOut: true,
        finishedReason: "print_timeout",
        sessionId: "sess-wrap",
        usage: { totalTokens: 15 },
      });
      expect(out.wrappedUp).toBeUndefined();
      expect(out.output).toContain("Finished half of the edits.");
      expect(out.note).toContain("Refusing a read-only run that cannot be confined");
    },
  );

  it.each(["off", "auto", "require"] as const)(
    "gets strict confinement after a confined work phase (policy %s)",
    async (policy) => {
      const scratch = tempDir("agy-wrap-scratch-");
      const reference = path.join(scratch, "reference");
      mkdirSync(reference);
      const { launches } = await timedOutWrite(
        policy,
        sandboxConfinement([tempDir("agy-wrap-state-")]),
        { writeScope: "workspace", writableDirs: [scratch], referenceDirs: [reference] },
      );

      expect(launches).toHaveLength(2);
      const [work, wrapUp] = launches as [string[], string[]];
      expect(work.some((arg) => arg.startsWith("ALLOW_DIR_"))).toBe(true);
      expect(wrapUp[0]).toBe(SANDBOX_EXEC);
      const profile = wrapUp[wrapUp.indexOf("-p") + 1]!;
      // Denies every write first, then allows only agy's own state and temp dirs.
      expect(profile).toMatch(/^\(deny file-write\*(?: \(with message [^\n]*\))?\)$/m);
      // No scratch carve-out, so nothing reopens the reference dir inside it.
      expect(profile).not.toContain("CARVE_");
      expect(wrapUp.some((arg) => /^ROOT_\d+=.*reference$/.test(arg))).toBe(true);
    },
  );

  it("keeps the git hooks that the work phase locked outside the workspace", async () => {
    // Under the temp dir, which strict mode lets agy write.
    const repo = realpathSync(tempDir("agy-wrap-repo-"));
    fixtureGit(repo, ["init", "-q"]);
    const cwd = path.join(repo, "packages", "app");
    mkdirSync(cwd, { recursive: true });
    const { launches } = await timedOutWrite(
      "auto",
      sandboxConfinement([tempDir("agy-wrap-state-")]),
      { cwd, writeScope: "workspace" },
    );

    const hooks = path.join(repo, ".git", "hooks");
    const denied = (args: string[], rule: RegExp) =>
      args.filter((arg) => rule.test(arg)).map((arg) => arg.slice(arg.indexOf("=") + 1));
    expect(launches).toHaveLength(2);
    expect(denied(launches[0]!, /^READONLY_\d+=/)).toContain(hooks);
    expect(denied(launches[1]!, /^ROOT_\d+=/)).toContain(hooks);
  });
});
