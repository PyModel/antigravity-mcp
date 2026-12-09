import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RunManager } from "../src/run-manager.js";
import { Delegator } from "../src/delegation.js";
import { Admission, QueueFullError } from "../src/concurrency.js";
import { CACHE_BYTE_BUDGET, FileRunStore, PROCESS_BOOT_ID } from "../src/run-store.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { redact } from "../src/egress.js";
import { appendTail } from "../src/runner-args.js";
import { classifyMessage } from "../src/failure.js";
import { CooldownRegistry, QuotaError } from "../src/quota.js";
import { groupSiblingsFor, renderAccountQuota } from "../src/account-quota.js";
import { QuotaInventory } from "../src/delegation-quota.js";
import { ModelRegistry } from "../src/models.js";
import { resolveRoute } from "../src/routing.js";
import { runAgy } from "../src/runner.js";
import { snapshotTree, treeChanged } from "../src/worktree.js";
import { captureFileManifest, diffFileManifests } from "../src/write-tracker.js";
import { buildStatusStructured } from "../src/status-view.js";
import { renderRunRecord, renderWriteSummaryLines } from "../src/render.js";
import { AGY_STATUS_OUTPUT_SCHEMA, LiveRunTracker, completedFromError } from "../src/live-runs.js";
import { FAST_TIMING, fakeAgy, fixtureGit, fullCaps, testConfig } from "./support.js";

// Regression tests for the invariants refuted by the Zap proof pass
// (test/zap-proofs.test.ts holds the proofs themselves).

describe("EGR-5: unterminated private key blocks", () => {
  it("redacts a streamed block's body before its END line arrives", () => {
    const body = "MIIEowIBAAKCAQEA7bq0secretbodysecretbody";
    for (const prefix of [
      `-----BEGIN RSA PRIVATE KEY-----\n${body}`,
      `key:\n-----BEGIN PRIVATE KEY-----\r\n${body}\r\n${body}\n`,
      `-----BEGIN ENCRYPTED PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00FF\n\n${body}`,
    ]) {
      const out = redact(prefix);
      expect(out.text).not.toContain(body.slice(0, 12));
      expect(out.count).toBe(1);
    }
  });

  it("keeps the prose after a header that is only mentioned", () => {
    const text =
      "A PEM file starts with -----BEGIN RSA PRIVATE KEY-----\nand the body follows on the next lines.";
    const out = redact(text);
    expect(out.text).toContain("and the body follows on the next lines.");
    expect(out.text).not.toContain("BEGIN RSA PRIVATE KEY");
  });

  it("leaves a complete block to the complete-block rule", () => {
    const block = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END PRIVATE KEY-----";
    const out = redact(`x ${block} y`);
    expect(out.text).toBe("x [redacted private key block] y");
    expect(out.count).toBe(1);
  });
});

describe("EGR-9: head-cut tails drop the partial word", () => {
  it("never keeps the suffix of a credential cut by the tail limit", () => {
    const key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    const line = `error: auth failed for ${key} while calling the API\n`;
    for (let max = 16; max < line.length * 2; max++) {
      const { text } = appendTail(line.repeat(3), "", max);
      for (const piece of text.split(/\s+/)) {
        if (piece && key.endsWith(piece) && piece !== key) {
          throw new Error(`max=${max} kept fragment "${piece}"`);
        }
      }
      expect(redact(text).text).not.toMatch(/[A-Z]{8}/);
    }
  });

  it("drops only a cut word, and keeps the tail whole when the cut lands on a word start", () => {
    expect(appendTail("aaaa bbbb cccc", "", 8)).toEqual({ text: " cccc", dropped: 9 });
    expect(appendTail("aaaa bbbb cccc", "", 9)).toEqual({ text: "bbbb cccc", dropped: 5 });
  });
});

describe("EGR-9: the quota detail is redacted before it is cut to 500 characters", () => {
  it("leaves no prefix of a key that straddles the cut", async () => {
    const key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    const head = "RESOURCE_EXHAUSTED (code 429): weekly usage limit reached. Resets in 3h. ";
    // Slide the key across the 500-character cut, whatever prefix classifyRun adds.
    for (let at = 440; at < 500; at++) {
      const error = `${head.padEnd(at, ".")}${key} end`;
      const agy = fakeAgy({ envelope: { status: "ERROR", error }, exitCode: 1 });
      const err = await runAgy(
        { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60 },
        testConfig,
        fullCaps,
        { spawn: agy.spawn, timing: FAST_TIMING },
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(QuotaError);
      // Persist and render redact again; a fragment below the 20-character floor would survive that.
      expect(redact((err as QuotaError).message).text, `key at ${at}`).not.toContain("sk-ABC");
    }
  });
});

describe("P1: lazily scrubbed stream text is redacted wherever it lands", () => {
  it("persists, lists and reads a streamed secret only in redacted form", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-p1-"));
    try {
      const store = new FileRunStore(dir);
      let t = 1_000_000;
      const rm = new RunManager(store, true, () => t);
      const key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
      const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7bq0secretbody";
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const meta = {
        tool: "delegate",
        lane: "read" as const,
        priority: "normal" as const,
        cwd: dir,
        timeoutSec: 60,
      };
      const h = rm.start(meta, async (ctx) => {
        ctx.markRunning();
        for (let i = 1; i <= 50; i++) {
          t += 200;
          ctx.onPartialText(`step ${i} token ${key}\n${pem}`);
        }
        await gate;
        return {
          output: "done",
          attempts: [],
          timedOut: false,
          deniedActions: [],
          usage: { ...EMPTY_USAGE },
          numTurns: 1,
          warm: false,
          redactions: 0,
        };
      });
      await new Promise((r) => setTimeout(r, 0));
      const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
      expect(files.length).toBeGreaterThan(0);
      for (const f of files) {
        const bytes = readFileSync(path.join(dir, f), "utf8");
        expect(bytes).not.toContain("ABCDEFGHIJ");
        expect(bytes).not.toContain("secretbody");
      }
      const live = store.get(h.runId)!;
      expect(live.partialOutput).toContain("[redacted openai key]");
      expect(JSON.stringify(live)).not.toContain("secretbody");
      expect(JSON.stringify(rm.list())).not.toContain("ABCDEFGHIJ");
      release();
      await h.promise;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ROUTE-3: the effort re-tier never lands on an excluded family", () => {
  it("drops a re-tiered sibling whose ID the family filter excludes", async () => {
    const models = new ModelRegistry(
      async () =>
        "gemini-3-flash-high\tGemini 3 Flash (High)\ngemini-flash-3-low\tGemini 3 Flash (Low)\n",
    );
    const route = await resolveRoute(
      {
        toolName: "delegate",
        chain: ["gemini-flash-3-low"],
        excludeFamilies: ["gemini-3"],
        effort: "high",
      },
      null,
      testConfig,
      models,
    ).catch((e: unknown) => e);
    if (route instanceof Error) {
      expect(route.message).toMatch(/excluded family/);
    } else {
      expect(
        (route as { candidates: { model?: string }[] }).candidates.map((c) => c.model),
      ).not.toContain("gemini-3-flash-high");
    }
  });
});

describe("CON-3: the queue-depth count is released by every exit", () => {
  it("frees the slot of a waiter that aborts or times out, so the cap admits the next one", async () => {
    const adm = new Admission(1, { maxQueueDepth: 1 });
    let release!: () => void;
    const holder = adm.run(undefined, () => new Promise<void>((r) => (release = r)));
    const ac = new AbortController();
    const aborted = adm.run(undefined, async () => "never", { signal: ac.signal });
    await expect(adm.run(undefined, async () => "full")).rejects.toBeInstanceOf(QueueFullError);
    ac.abort();
    await expect(aborted).rejects.toBeDefined();
    const timedOut = adm.run(undefined, async () => "never", { queueWaitTimeoutMs: 5 });
    await expect(timedOut).rejects.toBeDefined();
    const next = adm.run(undefined, async () => "ran");
    release();
    await holder;
    await expect(next).resolves.toBe("ran");
    expect(adm.queued).toBe(0);
  });
});

describe("AQ-2 and QUO-5: quota-group and cooldown lookups", () => {
  it("judges a model in two groups by any exhausted one, not only the first", async () => {
    const models = new ModelRegistry(async () => "claude-opus-5-5-high\tClaude Opus 5.5 (High)\n");
    const available = (await models.available())!;
    const now = Date.parse("2026-12-09T00:00:00Z");
    const members = "Models within this group: Claude Opus 5.5";
    const group = (name: string, remainingFraction: number) => ({
      name,
      description: members,
      buckets: [
        {
          name: `${name} Limit Remaining`,
          disabled: false,
          remainingFraction,
          resetTime: "2026-12-09T02:00:00Z",
        },
      ],
    });
    const quota = {
      available: true as const,
      groups: [group("Five Hour", 0.4), group("Weekly", 0)],
    };
    const g = groupSiblingsFor("claude-opus-5-5-high", available, quota, now);
    expect(g).toMatchObject({ groupName: "Weekly", exhausted: true, resetSeconds: 7200 });
  });

  it("never reads an inherited Object name as a cooldown", () => {
    const reg = new CooldownRegistry();
    for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(reg.cooling(name)).toBe(false);
      expect(reg.describe(name)).toBe(reg.describe("never-set"));
    }
  });
});

describe("P2: the run-store cache never serves a record another process changed", () => {
  it("sees rewrites, new files and deletions made through a second store on the same directory", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-p2-"));
    try {
      const reader = new FileRunStore(dir);
      const writer = new FileRunStore(dir);
      const base = {
        pid: process.pid,
        bootId: PROCESS_BOOT_ID,
        tool: "delegate",
        lane: "read" as const,
        priority: "normal" as const,
        cwd: dir,
        timeoutSec: 60,
      };
      writer.save({ ...base, runId: "run_p2cache_a", state: "running", enqueuedAt: 1 });
      expect(reader.list(10).map((r) => r.state)).toEqual(["running"]);
      for (let i = 0; i < 5; i++) {
        writer.save({
          ...base,
          runId: "run_p2cache_a",
          state: "completed",
          output: `v${i}`,
          enqueuedAt: 1,
        });
        expect(reader.list(10)[0]).toMatchObject({ state: "completed", output: `v${i}` });
      }
      writer.save({ ...base, runId: "run_p2cache_b", state: "queued", enqueuedAt: 2 });
      expect(reader.list(10).map((r) => r.runId)).toEqual(["run_p2cache_b", "run_p2cache_a"]);
      unlinkSync(path.join(dir, "run_p2cache_b.json"));
      expect(reader.list(10).map((r) => r.runId)).toEqual(["run_p2cache_a"]);
      const row = reader.list(10)[0]!;
      row.state = "failed";
      expect(reader.list(10)[0]!.state).toBe("completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("S3: the run-store cache stays within its byte budget", () => {
  it("caches up to the budget, still lists every record and frees bytes on delete", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-s3-"));
    const idOf = (i: number) => "run_s3budget_" + String(i).padStart(2, "0");
    try {
      const store = new FileRunStore(dir, { bootId: PROCESS_BOOT_ID });
      const big = "y".repeat(1024 * 1024);
      const n = Math.ceil(CACHE_BYTE_BUDGET / big.length) + 4;
      for (let i = 0; i < n; i++) {
        writeFileSync(
          path.join(dir, idOf(i) + ".json"),
          JSON.stringify({
            runId: idOf(i),
            pid: process.pid,
            bootId: PROCESS_BOOT_ID,
            tool: "delegate",
            lane: "read",
            priority: "normal",
            cwd: dir,
            timeoutSec: 60,
            state: "completed",
            enqueuedAt: i,
            output: i + ":" + big,
          }),
        );
      }
      const bytes = () => (store as unknown as { cachedBytes: number }).cachedBytes;
      for (let round = 0; round < 2; round++) {
        const rows = store.list(n);
        expect(rows).toHaveLength(n);
        expect(rows.map((r) => r.output?.split(":")[0])).toEqual(
          Array.from({ length: n }, (_, i) => String(n - 1 - i)),
        );
        expect(bytes()).toBeGreaterThan(0);
        expect(bytes()).toBeLessThanOrEqual(CACHE_BYTE_BUDGET);
      }
      for (let i = 0; i < n; i++) unlinkSync(path.join(dir, idOf(i) + ".json"));
      expect(store.list(n)).toEqual([]);
      expect(bytes()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P3: one status walk still sees every kind of change", () => {
  const mutations: [string, (root: string) => void, boolean][] = [
    ["tracked edit", (r) => writeFileSync(path.join(r, "a.txt"), "changed\n"), true],
    ["staged rename", (r) => fixtureGit(r, ["mv", "a.txt", "renamed.txt"]), true],
    ["new untracked file", (r) => writeFileSync(path.join(r, "new.txt"), "x"), true],
    [
      "new file in an ignored dir",
      (r) => writeFileSync(path.join(r, "build", "out.bin"), "x"),
      true,
    ],
    ["new ignored dir", (r) => mkdirSync(path.join(r, "build2")), true],
    [
      "excluded scratch dir created during the run",
      (r) => {
        mkdirSync(path.join(r, "scratch"));
        writeFileSync(path.join(r, "scratch", "s"), "x");
      },
      false,
    ],
    ["no change", () => undefined, false],
  ];

  for (const [name, mutate, changed] of mutations) {
    it(`${name} -> changed=${changed}`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "agy-p3-"));
      try {
        fixtureGit(root, ["init", "-q"]);
        writeFileSync(path.join(root, ".gitignore"), "build/\nbuild2/\nscratch/\n");
        writeFileSync(path.join(root, "a.txt"), "a\n");
        mkdirSync(path.join(root, "build"));
        fixtureGit(root, ["add", "."]);
        fixtureGit(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i"]);
        const opts = { excludeDirs: [path.join(root, "scratch")] };
        const before = await snapshotTree(root, opts);
        expect(before.method).toBe("git");
        mutate(root);
        expect(treeChanged(before, await snapshotTree(root, opts))).toBe(changed);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("F-HEAD-1: agy_status stays under its byte cap however long the queue", () => {
  const now = 1_765_000_000_000;
  const run = (i: number, state: "queued" | "running") => ({
    runId: `run_mf3k2a9x_${String(i).padStart(6, "0")}`,
    tool: "delegate_many",
    mode: "plan" as const,
    warm: false,
    state,
    startedAt: now,
    updatedAt: now,
    stepIndex: 0,
    stepType: "",
    tokens: 0,
    preview: state === "running" ? "step ".repeat(40) : "",
    fanout: {
      total: 4,
      completed: 0,
      legs: [0, 1, 2, 3].map((j) => ({
        label: `leg${j}`,
        model: `gemini-4-neon-high-${j}`,
        state: "queued" as const,
        stepIndex: 0,
        stepType: "",
        tokens: 0,
      })),
    },
  });
  const status = new Delegator(
    { ...testConfig, askModel: false },
    new ModelRegistry(async () => ""),
    fullCaps,
  ).status();

  for (const queued of [0, 60, 73, 200, 1000]) {
    it(`${queued} queued fan-out runs behind 4 running ones`, () => {
      const activeRuns = [
        ...Array.from({ length: queued }, (_, i) => run(i, "queued")),
        ...[0, 1, 2, 3].map((i) => run(100_000 + i, "running")),
      ];
      const out = buildStatusStructured({
        detail: "live",
        version: "2.2.0",
        protocolLabel: "2026-07-28",
        status,
        activeRuns,
        recentRuns: [],
        quota: null,
        now,
      });
      expect(Buffer.byteLength(JSON.stringify(out), "utf8")).toBeLessThanOrEqual(48_000);
      expect(() => AGY_STATUS_OUTPUT_SCHEMA.parse(out)).not.toThrow();
      expect(out.activeRuns.length + (out.activeRunsOmitted ?? 0)).toBe(activeRuns.length);
      if (out.activeRunsOmitted) {
        // Trimmed: the running runs a monitor is watching are kept first.
        expect(out.activeRuns.slice(0, 4).every((r) => r.state === "running")).toBe(true);
      } else {
        expect(out.activeRuns.map((r) => r.runId)).toEqual(activeRuns.map((r) => r.runId));
      }
    });
  }
});

describe("get_run lists every recorded changed file instead of pointing back at itself", () => {
  const changedFiles = Array.from({ length: 60 }, (_, i) => ({
    path: `f${i}.txt`,
    status: "added" as const,
    afterHash: "a".repeat(64),
  }));
  const writeSummary = { changedFiles, totalChanged: 260, truncated: true };

  it("get_run shows all 60 recorded files and says the rest were never recorded", () => {
    const text = renderRunRecord(
      {
        runId: "run_getrun_list",
        pid: process.pid,
        tool: "delegate",
        lane: "write",
        priority: "normal",
        cwd: "/w",
        timeoutSec: 60,
        state: "completed",
        enqueuedAt: 1,
        writeSummary,
      },
      "n0nce",
    );
    expect(text).toContain("f59.txt");
    expect(text).not.toContain("inspect via get_run");
    expect(text).toContain("200 more not recorded");
  });

  it("delegate output still caps at 40 and points to get_run", () => {
    const lines = renderWriteSummaryLines(writeSummary);
    expect(lines.join("\n")).not.toContain("f40.txt");
    expect(lines.at(-1)).toContain("inspect via get_run");
  });
});

describe("R3: a step without usage keeps the run's token count", () => {
  it("reports the last streamed total instead of dropping to 0", async () => {
    const step = (i: number, usage?: number) =>
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "c-r3",
          step_index: i,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "x",
          ...(usage
            ? { usage: { input_tokens: usage, output_tokens: 0, total_tokens: usage } }
            : {}),
        },
      });
    const stdout =
      [
        JSON.stringify({ event: "init", conversation_id: "c-r3", init: { cwd: "/repo" } }),
        step(1, 500),
        step(2),
        step(3),
        JSON.stringify({
          event: "result",
          result: { conversation_id: "c-r3", status: "SUCCESS", response: "ok", num_turns: 1 },
        }),
      ].join("\n") + "\n";
    const seen: number[] = [];
    await runAgy(
      {
        prompt: "q",
        cwd: "/repo",
        model: "M",
        timeoutSec: 60,
        onProgress: (p) => seen.push(p.tokens),
      },
      testConfig,
      fullCaps,
      { spawn: fakeAgy({ stdout }).spawn, timing: FAST_TIMING },
    );
    expect(seen).toEqual([500, 500, 500]);
  });
});

describe("R1: a run that loses its connection mid-work says it can be resumed", () => {
  it("classifies agy's dropped-connection message as a network failure", () => {
    for (const msg of [
      "There was a network issue connecting to the server, please try again.",
      "There was a network issue connecting to the server, please try again. (response may be truncated)",
    ]) {
      expect(classifyMessage(msg)).toBe("network");
    }
  });

  it("get_run tells the caller to follow_up a failed run that kept its session", () => {
    const base = {
      runId: "run_r1resume",
      pid: process.pid,
      tool: "delegate",
      lane: "write" as const,
      priority: "normal" as const,
      cwd: "/w",
      timeoutSec: 60,
      enqueuedAt: 1,
      error: "There was a network issue connecting to the server, please try again.",
    };
    const failed = renderRunRecord({ ...base, state: "failed", sessionId: "conv-r1" }, "n0nce");
    expect(failed).toMatch(/resumable: .*follow_up with session_id conv-r1/);
    expect(renderRunRecord({ ...base, state: "failed" }, "n0nce")).not.toContain("resumable");
    expect(
      renderRunRecord(
        { ...base, state: "completed", sessionId: "conv-r1", error: undefined },
        "n0nce",
      ),
    ).not.toContain("resumable");
  });
});

describe("R4: finished runs split queue wait from run time", () => {
  it("counts run time from leaving the queue and reports the wait as queuedMs", () => {
    let clock = 1_000;
    const live = new LiveRunTracker(false, () => clock);
    const id = live.start({ runId: "run_r4ran", tool: "delegate", mode: "plan" });
    clock += 30_000;
    live.update(id, { state: "running" });
    clock += 5_000;
    const done = live.finish(id, {
      ...completedFromError("delegate", "plan", new Error("boom")),
      startedAt: 1_000,
    });
    expect(done).toMatchObject({ queuedMs: 30_000, durationMs: 5_000, startedAt: 31_000 });
    expect(done.finishedReason).toBeUndefined();
  });

  it("marks a run cancelled while still queued as not_started with no run time", () => {
    let clock = 1_000;
    const live = new LiveRunTracker(false, () => clock);
    const id = live.start({ runId: "run_r4queued", tool: "delegate", mode: "plan" });
    clock += 2_530_000;
    const done = live.finish(id, {
      ...completedFromError("delegate", "plan", new Error("agy run cancelled by client.")),
      startedAt: 1_000,
    });
    expect(done).toMatchObject({
      durationMs: 0,
      queuedMs: 2_530_000,
      finishedReason: "not_started",
      status: "error",
    });
  });
});

describe("W5: an exhausted quota group is named in one plain line with its reset time", () => {
  const now = Date.parse("2026-12-09T00:00:00Z");
  const quota = {
    available: true as const,
    groups: [
      {
        name: "Claude and GPT",
        description: "Models within this group: Claude Opus 5.5",
        buckets: [
          {
            name: "Weekly Limit Remaining",
            disabled: false,
            remainingFraction: 0,
            resetTime: "2026-12-15T04:25:52Z",
          },
          { name: "Five Hour Limit Remaining", disabled: true, remainingFraction: 0.26 },
        ],
      },
    ],
  };

  it("agy_status leads the group with EXHAUSTED and the absolute reset time", () => {
    const lines = renderAccountQuota(quota, now);
    expect(lines[1]).toBe(
      "  EXHAUSTED Claude and GPT, 6d 4h 25m left (until 2026-12-15T04:25:52.000Z)",
    );
  });

  it("the routing refusal names the group even when the model has its own cooldown", async () => {
    const cooldowns = new CooldownRegistry(undefined, () => now);
    cooldowns.set("claude-opus-5-5-high", 534_352);
    const inventory = new QuotaInventory(
      testConfig,
      fullCaps,
      new ModelRegistry(async () => "claude-opus-5-5-high\tClaude Opus 5.5 (High)\n"),
      cooldowns,
      { accountQuota: async () => quota, now: () => now },
    );
    expect(await inventory.coolingFor("claude-opus-5-5-high")).toBe(
      'shared quota group "Claude and GPT" exhausted, 6d 4h 25m left (until 2026-12-15T04:25:52.000Z)',
    );
  });
});

describe("W1: the write summary marks gitignored files under every root and lists them last", () => {
  it("checks a dirs root against its own .gitignore and puts ignored output after real edits", async () => {
    const make = (name: string) => {
      const root = mkdtempSync(path.join(tmpdir(), `agy-w1-${name}-`));
      fixtureGit(root, ["init", "-q"]);
      writeFileSync(path.join(root, ".gitignore"), "build/\n__pycache__/\n");
      mkdirSync(path.join(root, "pkg"));
      return root;
    };
    const cwd = make("cwd");
    const extra = make("extra");
    try {
      const before = await captureFileManifest([cwd, extra]);
      mkdirSync(path.join(cwd, "pkg", "__pycache__"));
      writeFileSync(path.join(cwd, "pkg", "__pycache__", "m.pyc"), "x");
      writeFileSync(path.join(cwd, "edit.ts"), "x");
      mkdirSync(path.join(extra, "build"));
      writeFileSync(path.join(extra, "build", "app.bin"), "x");
      writeFileSync(path.join(extra, "brief.md"), "x");
      const after = await captureFileManifest([cwd, extra]);
      const summary = await diffFileManifests(before, after, { cwd });
      const flags = summary.changedFiles.map((f) => [path.basename(f.path), f.gitignored === true]);
      expect(flags.slice(0, 2).every(([, ignored]) => !ignored)).toBe(true);
      expect(Object.fromEntries(flags)).toEqual({
        "edit.ts": false,
        "brief.md": false,
        "m.pyc": true,
        "app.bin": true,
      });
      expect(renderWriteSummaryLines(summary)[0]).toMatch(
        /not attributed to the run.*2 gitignored listed last/,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extra, { recursive: true, force: true });
    }
  });
});
