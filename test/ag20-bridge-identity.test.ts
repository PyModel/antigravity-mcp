// AG-20: every run reply and agy_status name the bridge version and instance that
// answered, and a newer version installed on disk is announced once per change.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNonceHeader } from "../hooks/parser.js";
import { BRIDGE_INSTANCE, VersionDriftMonitor, bridgeField } from "../src/bridge-identity.js";
import type { Delegator } from "../src/delegation.js";
import { MemoryRunStore, PROCESS_BOOT_ID } from "../src/run-store.js";
import { createToolHandler, VERSION, type ToolResponse } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

const live: Delegator[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const firstLine = (t: string) => t.split("\n")[0] ?? "";
const work = () => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag20-")));
  dirs.push(d);
  return d;
};

describe("AG-20: bridge identity in replies", () => {
  it("names version and short instance id; the instance is this process's boot id", () => {
    expect(BRIDGE_INSTANCE).toBe(PROCESS_BOOT_ID.slice(0, 8));
    expect(bridgeField()).toBe(`bridge: v${VERSION} #${BRIDGE_INSTANCE}`);
  });

  it("a delegation reply, a detached reply and get_run all carry the bridge field", async () => {
    const agy = fakeAgy({ answer: "done" });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const sync = await delegate({ prompt: "hi", cwd: work() });
    const syncText = textOf(sync);
    expect(firstLine(syncText)).toContain(bridgeField());
    // The Claude Code mod still parses the header, and the fence is untouched.
    const parsed = parseNonceHeader(syncText);
    expect(parsed?.runId).toMatch(/^run_/);
    expect(firstLine(syncText)).toMatch(/^\[antigravity-mcp [0-9a-f]{12}\] /);
    const plugin = (asCall(sync)._meta?.["claude/plugins"] as Record<string, unknown>)?.[
      "antigravity-mcp"
    ] as { bridge?: unknown };
    expect(plugin?.bridge).toEqual({ version: VERSION, instance: BRIDGE_INSTANCE });

    const detached = textOf(await delegate({ prompt: "bg", cwd: work(), background: true }));
    expect(detached).toContain(bridgeField());
    expect(textOf(await getRun({ run_id: parsed!.runId! }))).toContain(bridgeField());
  });

  it("agy_status names the instance and says the reply hex is a fence, not an id", async () => {
    const { cfg, delegator } = makeDelegator({ spawn: fakeAgy({ answer: "x" }).spawn });
    live.push(delegator);
    const status = textOf(
      await createToolHandler(toolNamed("agy_status"), cfg, delegator)({ detail: "live" }),
    );
    expect(status).toContain(bridgeField());
    expect(status).toMatch(/fence, not an id/);
  });
});

describe("AG-20: version drift on disk", () => {
  it("announces a newer installed version once per change and reads at most once a minute", () => {
    let installed = "2.7.0";
    let reads = 0;
    let now = 0;
    const drift = new VersionDriftMonitor({
      running: "2.7.0",
      readInstalled: () => {
        reads++;
        return installed;
      },
      now: () => now,
    });
    expect(drift.consumeHeaderNotice()).toBeUndefined();

    installed = "2.8.0";
    now += 30_000; // within the interval: no re-read yet
    expect(drift.consumeHeaderNotice()).toBeUndefined();
    now += 31_000;
    const notice = drift.consumeHeaderNotice();
    expect(notice).toContain("installed v2.8.0 on disk");
    expect(notice).toContain("this server runs v2.7.0");
    expect(notice).toMatch(/restart the MCP server/);
    expect(drift.consumeHeaderNotice()).toBeUndefined(); // once per change
    expect(drift.statusLine()).toContain("v2.8.0"); // but status keeps it

    now += 61_000;
    installed = "2.8.1";
    expect(drift.consumeHeaderNotice()).toContain("v2.8.1");
    expect(reads).toBe(3);
  });

  it("an unreadable package.json is not drift", () => {
    const drift = new VersionDriftMonitor({
      running: "2.7.0",
      readInstalled: () => undefined,
      now: () => 0,
    });
    expect(drift.consumeHeaderNotice()).toBeUndefined();
    expect(drift.statusLine()).toBeUndefined();
  });

  it("the drift notice reaches run replies and agy_status through the handler", async () => {
    const drift = new VersionDriftMonitor({
      running: VERSION,
      readInstalled: () => "99.0.0",
      now: () => 0,
    });
    const { cfg, delegator } = makeDelegator({ spawn: fakeAgy({ answer: "ok" }).spawn });
    live.push(delegator);
    const opts = { versionDrift: drift };
    const reply = textOf(
      await createToolHandler(
        toolNamed("delegate"),
        cfg,
        delegator,
        opts,
      )({
        prompt: "hi",
        cwd: work(),
      }),
    );
    expect(reply).toContain("installed v99.0.0 on disk");
    const status = textOf(
      await createToolHandler(toolNamed("agy_status"), cfg, delegator, opts)({ detail: "live" }),
    );
    expect(status).toContain("installed v99.0.0 on disk");
  });
});
