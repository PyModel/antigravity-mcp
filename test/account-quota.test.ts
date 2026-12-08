import { describe, expect, it } from "vitest";
import {
  exhaustedGroupFor,
  formatSpan,
  groupSiblingsFor,
  modelMatchesGroupMember,
  parseAccountQuota,
  parseGroupMembers,
  readAccountQuota,
  renderAccountQuota,
  versionAtLeast,
  type UsageExec,
} from "../src/account-quota.js";
import { parseListing } from "../src/models.js";
import { GEMINI4_LISTING } from "./gemini4-fixture.js";

/** `agy usage --json`, captured verbatim from agy 1.5.22 on 2026-12-02. */
const USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t7%\t2026-12-08T09:03:49Z\n" +
    "Gemini Models\tFive Hour Limit Remaining\t73%\t2026-12-03T01:11:16Z\n" +
    "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-04T09:56:47Z\n" +
    "Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description:
            "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, " +
            "Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.07089553028345108,
              reset_time: "2026-12-08T09:03:49Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.7339178323745728,
              reset_time: "2026-12-03T01:11:16Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-04T09:56:47Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

const NOW = Date.parse("2026-12-02T22:42:00Z");

describe("versionAtLeast", () => {
  it.each([
    ["1.5.22", true],
    ["1.6.0", true],
    ["2.0.0-beta", true],
    ["1.5.21", false],
    ["1.2.0", false],
    ["unknown (spawn agy ENOENT)", false],
  ])("%s >= 1.5.22 is %s", (version, expected) => {
    expect(versionAtLeast(version, "1.5.22")).toBe(expected);
  });
});

describe("parseAccountQuota", () => {
  it("reads every group and bucket agy reports", () => {
    const q = parseAccountQuota(USAGE_JSON);
    expect(q).toMatchObject({ available: true });
    if (!q?.available) throw new Error("unreachable");
    expect(q.groups.map((g) => g.name)).toEqual(["Gemini Models", "Claude and GPT models"]);
    expect(q.groups[0]!.buckets[0]).toMatchObject({ window: "weekly", disabled: false });
    expect(q.groups[1]!.buckets[1]).toMatchObject({ window: "5h", disabled: true });
  });

  it("reports an ERROR envelope as unavailable, with agy's reason", () => {
    const q = parseAccountQuota(
      JSON.stringify({ status: "ERROR", error: "no account quota for API key sessions" }),
    );
    expect(q).toEqual({ available: false, reason: "no account quota for API key sessions" });
  });

  it("returns undefined for output it does not recognise, rather than inventing figures", () => {
    expect(parseAccountQuota("Gemini Models\tWeekly\t7%")).toBeUndefined();
    expect(parseAccountQuota(JSON.stringify({ status: "SUCCESS", response: "x" }))).toBeUndefined();
  });
});

describe("readAccountQuota", () => {
  const exec =
    (stdout: string, code = 0, stderr = ""): UsageExec =>
    async () => ({ stdout, stderr, code });

  it("does not run an agy that predates the usage subcommand", async () => {
    let ran = false;
    const q = await readAccountQuota("agy", "1.5.21", async () => {
      ran = true;
      return { stdout: "", stderr: "", code: 0 };
    });
    expect(ran).toBe(false);
    expect(q).toMatchObject({ available: false });
    if (q.available) throw new Error("unreachable");
    expect(q.reason).toContain('agy -p "/usage"');
  });

  it("asks for JSON and parses it", async () => {
    let args: string[] = [];
    const q = await readAccountQuota("agy", "1.5.22", async (a) => {
      args = a;
      return { stdout: USAGE_JSON, stderr: "", code: 0 };
    });
    expect(args).toEqual(["usage", "--json"]);
    expect(q.available).toBe(true);
  });

  it("explains a failed run instead of throwing", async () => {
    const q = await readAccountQuota("agy", "1.5.22", exec("", 2, "error: not signed in\nmore"));
    expect(q).toEqual({
      available: false,
      reason: "`agy usage --json` exited 2: error: not signed in",
    });
    const thrown = await readAccountQuota("agy", "1.5.22", async () => {
      throw new Error("spawn agy ENOENT");
    });
    expect(thrown).toEqual({ available: false, reason: "spawn agy ENOENT" });
  });
});

describe("renderAccountQuota", () => {
  it("shows what is left per group, marks exhaustion, and names the shared models", () => {
    const lines = renderAccountQuota(parseAccountQuota(USAGE_JSON)!, NOW);
    expect(lines[0]).toMatch(/^account quota \(agy usage/);
    expect(lines).toContain(
      "  Gemini Models: weekly 7% left, resets in 5d 10h 21m (2026-12-08T09:03:49Z); " +
        "5-hour 73% left, resets in 2h 29m (2026-12-03T01:11:16Z)",
    );
    expect(lines).toContain(
      "  Claude and GPT models: weekly 0% left — exhausted, resets in 1d 11h 14m " +
        "(2026-12-04T09:56:47Z); 5-hour not applying",
    );
    expect(lines).toContain("    shared by: Claude Opus 5.5, Claude Sonnet 5.5");
  });

  it("says why the quota is unavailable", () => {
    expect(renderAccountQuota({ available: false, reason: "agy is not installed" })).toEqual([
      "account quota (agy usage): unavailable — agy is not installed",
    ]);
  });

  it("formats spans the way agy's /usage does", () => {
    expect(formatSpan(30)).toBe("<1m");
    expect(formatSpan(3 * 86_400 + 4 * 3600 + 5 * 60)).toBe("3d 4h 5m");
    expect(formatSpan(7200)).toBe("2h");
  });
});

describe("shared quota group membership", () => {
  const models = parseListing(
    GEMINI4_LISTING +
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)\n" +
      "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)\n",
  );

  it("maps group descriptions to listed model siblings and ignores expired resets", () => {
    const quota = parseAccountQuota(USAGE_JSON)!;
    expect(parseGroupMembers(quota.available ? quota.groups[1]!.description : undefined)).toEqual([
      "Claude Opus 5.5",
      "Claude Sonnet 5.5",
    ]);
    expect(
      modelMatchesGroupMember(
        models.find((m) => m.id === "gemini-4-neon-high")!,
        "Gemini 4 Neon",
      ),
    ).toBe(true);
    expect(
      modelMatchesGroupMember(
        models.find((m) => m.id === "gemini-pro-orchestrator-neon")!,
        "Orchestrator (Neon)",
      ),
    ).toBe(true);

    const claudeGroup = groupSiblingsFor("claude-opus-5-5-high", models, quota, NOW);
    expect(claudeGroup?.groupName).toBe("Claude and GPT models");
    expect(claudeGroup?.siblings).toEqual(["claude-opus-5-5-high", "claude-sonnet-5-5-high"]);
    expect(claudeGroup?.exhausted).toBe(true);
    expect(exhaustedGroupFor("claude-sonnet-5-5-high", models, quota, NOW)?.groupName).toBe(
      "Claude and GPT models",
    );
    expect(exhaustedGroupFor("gemini-4-neon-high", models, quota, NOW)).toBeUndefined();
    // After the weekly reset timestamp passes, the stale snapshot must not keep blocking.
    const afterReset = Date.parse("2026-12-05T00:00:00Z");
    expect(exhaustedGroupFor("claude-sonnet-5-5-high", models, quota, afterReset)).toBeUndefined();
  });
});
