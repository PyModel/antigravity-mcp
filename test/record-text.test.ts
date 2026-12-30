import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createToolHandler } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed, type FakeAgyOptions } from "./support.js";

interface Reply {
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function bridge(response: FakeAgyOptions, overrides: { onFailure?: "strict" | "fallback" } = {}) {
  const { delegator, cfg } = makeDelegator({ spawn: fakeAgy(response).spawn, cfg: overrides });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await createToolHandler(toolNamed(name), cfg, delegator)(args)) as Reply;
  return { delegator, call };
}

/** What a host such as OpenCode Code Mode gives its model when a reply has structured data. */
const seenByModel = (reply: Reply) => JSON.stringify(reply.structuredContent);
const cwd = process.cwd();

describe("replies for hosts that read only structuredContent", () => {
  it("keeps the error and the partial answer of a failed run", async () => {
    const { delegator, call } = bridge({
      envelope: { response: "partial answer", status: "ERROR", error: "upstream broke" },
      exitCode: 1,
    });
    try {
      const reply = await call("delegate", { prompt: "test", cwd });
      expect(reply.isError).toBe(true);
      expect(seenByModel(reply)).toContain("upstream broke");
      expect(seenByModel(reply)).toContain("partial answer");
      expect(reply.structuredContent).toMatchObject({
        complete: false,
        record_text: reply.content[0]!.text,
      });
    } finally {
      delegator.shutdown();
    }
  });

  it("keeps the error of a failed run that has no partial answer", async () => {
    const { delegator, call } = bridge({
      envelope: { response: "", status: "ERROR", error: "upstream broke", conversationId: "" },
      exitCode: 1,
    });
    try {
      const reply = await call("delegate", { prompt: "test", cwd });
      expect(reply.isError).toBe(true);
      expect(seenByModel(reply)).toContain("upstream broke");
    } finally {
      delegator.shutdown();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a finished answer when its output file cannot be written",
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "record-text-")));
      mkdirSync(join(dir, "ro"));
      chmodSync(join(dir, "ro"), 0o555);
      const { delegator, call } = bridge({ envelope: { response: "finished answer" } });
      try {
        const reply = await call("delegate", {
          prompt: "test",
          cwd: dir,
          write: true,
          output_path: "ro/out.md",
        });
        expect(reply.structuredContent).toHaveProperty("output_error");
        expect(seenByModel(reply)).toContain("finished answer");
      } finally {
        delegator.shutdown();
        chmodSync(join(dir, "ro"), 0o755);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("keeps one receipt across background dispatch, failure and strict replay", async () => {
    const { delegator, call } = bridge(
      {
        envelope: { response: "partial answer", status: "ERROR", error: "upstream broke" },
        exitCode: 1,
      },
      { onFailure: "strict" },
    );
    try {
      const task = { prompt: "test", cwd, background: true, idempotency_key: "pi-replay" };
      const receipt = await call("delegate", task);
      const run_id = receipt.structuredContent?.run_id;
      expect(run_id).toMatch(/^run_/);
      const fetched = await call("get_run", { run_id, wait_sec: 5 });
      const replay = await call("delegate", task);
      for (const reply of [fetched, replay]) {
        expect(reply.isError).toBe(true);
        expect(reply.structuredContent).toMatchObject({
          run_id,
          state: "failed",
          complete: false,
          record_text: reply.content[0]!.text,
        });
        expect(seenByModel(reply)).toContain("partial answer");
      }
      expect(seenByModel(replay)).toContain("strict mode");
    } finally {
      delegator.shutdown();
    }
  });

  it("keeps the first finished answer of a wait on several runs", async () => {
    const { delegator, call } = bridge({ envelope: { response: "finished answer" } });
    try {
      await call("delegate", { prompt: "test", cwd });
      const run_ids = [delegator.recentRuns(1)[0]!.runId];
      const reply = await call("get_run", { run_ids });
      expect(reply.structuredContent).toMatchObject({ done: true, settled_run_ids: run_ids });
      expect(seenByModel(reply)).toContain("finished answer");
      const brief = await call("get_run", { run_ids, include_output: false });
      expect(seenByModel(brief)).not.toContain("finished answer");
    } finally {
      delegator.shutdown();
    }
  });

  it("hides secrets and cuts long output in the copy too", async () => {
    const secret = "ghp_" + "a1B2".repeat(9);
    const { delegator, call } = bridge({
      envelope: {
        response: secret + " " + "x".repeat(500_000),
        status: "ERROR",
        error: "upstream broke",
      },
      exitCode: 1,
    });
    try {
      const reply = await call("delegate", { prompt: "test", cwd });
      expect(reply.structuredContent?.record_text).toBe(reply.content[0]!.text);
      expect(seenByModel(reply)).toContain("untrusted partial output begins");
      expect(seenByModel(reply)).not.toContain(secret);
      expect(seenByModel(reply).length).toBeLessThan(400_000);
    } finally {
      delegator.shutdown();
    }
  });

  it.each([
    ["cancel_run", { all: true }],
    ["steer_run", { all_active: true, message: "stop" }],
  ])("keeps the explanation of %s", async (tool, args) => {
    const { delegator, call } = bridge({ envelope: { response: "unused" } });
    try {
      const reply = await call(tool, args);
      expect(reply.structuredContent?.record_text).toBe(reply.content[0]!.text);
    } finally {
      delegator.shutdown();
    }
  });

  it("does not send a JSON answer twice", async () => {
    const { delegator, call } = bridge({
      envelope: { response: '{"ok":true}', structuredOutput: { ok: true } },
    });
    try {
      const reply = await call("delegate", { prompt: "test", cwd });
      expect(reply.structuredContent).toMatchObject({ result: { ok: true } });
      expect(reply.structuredContent).not.toHaveProperty("record_text");
    } finally {
      delegator.shutdown();
    }
  });
});
