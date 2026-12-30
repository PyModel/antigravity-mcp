import { describe, it, expect } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { VERSION } from "../src/server.js";
import { TOOLS } from "../src/tools.js";

/**
 * The built server over real stdio, driving a fake agy executable. Unit tests
 * swap the spawn seam; this suite proves what they cannot: the bundle starts,
 * speaks JSON-RPC on stdout without pollution, reaps the processes it spawns,
 * and exits when its client goes away.
 */
const ROOT = path.join(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "dist", "index.js");
const FAKE_AGY = path.join(ROOT, "test", "fixtures", "fake-agy.mjs");

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

function sandbox() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-e2e-")));
  const pids = path.join(dir, "pids");
  const work = path.join(dir, "work");
  mkdirSync(pids, { recursive: true });
  mkdirSync(work, { recursive: true });
  const inherited: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("AGY_") && !k.startsWith("GIT_")) inherited[k] = v;
  }
  const env: Record<string, string> = {
    ...inherited,
    // Inherited from an agent host, this depth would make the server refuse to
    // delegate at all; the suite is the top of its own chain.
    AGY_DELEGATION_DEPTH: "0",
    AGY_PATH: FAKE_AGY,
    AGY_ASK_MODEL: "false",
    AGY_WARM_SESSIONS: "false",
    AGY_UPDATE_CHECK: "off",
    AGY_DAEMON: "off",
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
    FAKE_AGY_PIDS: pids,
  };
  const agyPids = () =>
    readdirSync(pids)
      .map(Number)
      .filter((pid) => Number.isFinite(pid));
  const cleanup = () => {
    try {
      for (const pid of agyPids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    } catch {
      // Directory may already be gone.
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, work, env, agyPids, cleanup };
}

type ConnectOptions = {
  versionNegotiation?: ConstructorParameters<typeof Client>[1] extends infer O
    ? O extends { versionNegotiation?: infer V }
      ? V
      : never
    : never;
  workspace?: string;
  sample?: (prompt: string) => string;
  elicitAnswer?:
    { action: "accept"; content: Record<string, string | boolean> } | { action: "decline" };
  onElicit?: (message: string) => void;
};

async function withSession<T>(
  fn: (ctx: {
    s: ReturnType<typeof sandbox>;
    connect: (env?: Record<string, string>, opts?: ConnectOptions) => Promise<Client>;
  }) => Promise<T>,
): Promise<T> {
  const s = sandbox();
  const localClients: Client[] = [];
  const localTransports: StdioClientTransport[] = [];
  const connect = async (
    env: Record<string, string> = s.env,
    opts: ConnectOptions = {},
  ): Promise<Client> => {
    const client = new Client(
      { name: "e2e", version: "0" },
      {
        ...(opts.versionNegotiation ? { versionNegotiation: opts.versionNegotiation } : {}),
        capabilities: {
          ...(opts.elicitAnswer ? { elicitation: { form: {} } } : {}),
          ...(opts.sample ? { sampling: {} } : {}),
        },
      },
    );
    if (opts.sample) {
      const sample = opts.sample;
      client.setRequestHandler("sampling/createMessage", async ({ params }) => ({
        model: "fixture",
        role: "assistant",
        content: { type: "text", text: sample(JSON.stringify(params)) },
      }));
    }
    if (opts.elicitAnswer) {
      const answer = opts.elicitAnswer;
      const onElicit = opts.onElicit;
      client.setRequestHandler("elicitation/create", async ({ params }) => {
        onElicit?.(params.message);
        return answer;
      });
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: opts.workspace ? [SERVER, "workspace", opts.workspace] : [SERVER],
      env,
      stderr: "ignore",
    });
    localTransports.push(transport);
    await client.connect(transport);
    localClients.push(client);
    return client;
  };
  try {
    return await fn({ s, connect });
  } finally {
    await Promise.all([
      ...localClients.map((c) => c.close().catch(() => {})),
      ...localTransports.map((t) => t.close().catch(() => {})),
    ]);
    s.cleanup();
  }
}

const textOf = (res: unknown): string =>
  ((res as { content: { text: string }[] }).content ?? []).map((c) => c.text).join("\n");

// Each test spawns one or more built servers, and the suite runs them concurrently.
// Green hosted runs took up to 4.6s for one test (2026-12-08), close to vitest's 5s
// default, and one macOS run timed out; 20s keeps about 4x headroom.
describe.concurrent("the built server over stdio", { timeout: 20_000 }, () => {
  it("handshakes with the package version and lists every tool", async () =>
    withSession(async ({ connect }) => {
      const client = await connect();
      expect(client.getServerVersion()?.version).toBe(VERSION);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    }));

  it("negotiates MCP 2026-07-28 (modern era) via server/discover with auto and pinned modes", async () =>
    withSession(async ({ s, connect }) => {
      const autoClient = await connect(s.env, { versionNegotiation: { mode: "auto" } });
      expect(autoClient.getProtocolEra()).toBe("modern");
      expect(autoClient.getServerVersion()?.version).toBe(VERSION);
      const listed = await autoClient.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());

      const pinnedClient = await connect(s.env, {
        versionNegotiation: { mode: { pin: "2026-07-28" } },
      });
      expect(pinnedClient.getProtocolEra()).toBe("modern");
      // Verify omitting cwd on stateless 2026-07-28 falls back cleanly without push listRoots errors.
      const omittedCwdCall = await pinnedClient.callTool({
        name: "delegate",
        arguments: { prompt: "hello modern default cwd" },
      });
      expect(omittedCwdCall.isError).toBeFalsy();
      expect(textOf(omittedCwdCall)).toContain("session: conv-e2e-1");
      const call = await pinnedClient.callTool({
        name: "delegate",
        arguments: { prompt: "hello modern", cwd: s.work },
      });
      expect(call.isError).toBeFalsy();
      expect(textOf(call)).toContain("session: conv-e2e-1");
    }));

  it.each(["modern", "legacy"] as const)(
    "scopes workspace tools and confirms note changes over %s stdio",
    async (era) =>
      withSession(async ({ s, connect }) => {
        let approvals = 0;
        const client = await connect(
          { ...s.env, AGY_ALLOWED_ROOTS: s.work, PI_AGY_COMMIT: "1", PI_OFFLINE: "0" },
          {
            workspace: s.work,
            versionNegotiation:
              era === "modern" ? { mode: { pin: "2026-07-28" } } : { mode: "legacy" },
            elicitAnswer: { action: "accept", content: { approve: true } },
            onElicit: () => approvals++,
            sample: (prompt) =>
              prompt.includes("Check assumptions") ? "Fixture opinion" : "Missing material",
          },
        );
        const { tools } = await client.listTools();
        expect(tools.find((t) => t.name === "project_history")?.annotations?.readOnlyHint).toBe(
          true,
        );
        expect(tools.find((t) => t.name === "project_commit")?.annotations?.readOnlyHint).toBe(
          false,
        );
        expect(tools.find((t) => t.name === "project_notes")?.annotations?.destructiveHint).toBe(
          true,
        );
        const names = tools.map((t) => t.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "delegate",
            "project_history",
            "project_symbols",
            "project_notes",
          ]),
        );
        const opinion = await client.callTool({
          name: "model_consult",
          arguments: { objective: "critique", text: "Check assumptions" },
        });
        expect(textOf(opinion)).toBe("Fixture opinion");
        const single = await client.callTool({
          name: "model_consult",
          arguments: { objective: "critique", text: "Check assumptions", models: ["primary"] },
        });
        expect(JSON.parse(textOf(single))).toEqual([{ model: "fixture", text: "Fixture opinion" }]);
        const panel = await client.callTool({
          name: "model_consult",
          arguments: {
            objective: "design",
            text: "Check assumptions",
            models: ["primary", "secondary"],
          },
        });
        expect(JSON.parse(textOf(panel))).toEqual(
          Array(2).fill({ model: "fixture", text: "Fixture opinion" }),
        );
        const note = (action: string) =>
          client.callTool({
            name: "project_notes",
            arguments: { action, key: "scope", text: "Inspect task boundaries" },
          });
        const saved = await note("save");
        expect(textOf(saved)).toContain("Saved.");
        expect(approvals).toBe(1);
        expect(textOf(await note("search"))).toContain("Inspect task boundaries");
        const headless = await connect(s.env, {
          workspace: s.work,
          versionNegotiation: { mode: "legacy" },
        });
        expect(
          (
            await headless.callTool({
              name: "project_notes",
              arguments: { action: "remove", key: "scope" },
            })
          ).isError,
        ).toBe(true);
        expect(textOf(await note("search"))).toContain("Inspect task boundaries");
        expect((await note("remove")).isError).toBeFalsy();
        expect(approvals).toBe(2);
        const git = (...args: string[]) =>
          execFileSync("git", args, {
            cwd: s.work,
            env: {
              ...s.env,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: path.join(s.work, "empty"),
              GIT_AUTHOR_NAME: "Fixture",
              GIT_AUTHOR_EMAIL: "test@example.invalid",
              GIT_COMMITTER_NAME: "Fixture",
              GIT_COMMITTER_EMAIL: "test@example.invalid",
            },
            encoding: "utf8",
          });
        git("init", "-q", "-b", "topic");
        git("config", "user.name", "Fixture");
        git("config", "user.email", "test@example.invalid");
        git("config", "commit.gpgsign", "false");
        git("config", "core.hooksPath", path.join(s.work, "hooks"));
        git("commit", "--allow-empty", "-qm", "First");
        mkdirSync(path.join(s.work, "example"));
        writeFileSync(path.join(s.work, "example", "data"), "fixture");
        git("add", "example");
        const commit = await client.callTool({
          name: "project_commit",
          arguments: { subject: "Add fixture" },
        });
        expect(textOf(commit)).toContain("committed");
        expect(approvals).toBe(3);
        expect(git("log", "-1", "--format=%s").trim()).toBe("Add fixture");
      }),
  );

  it.each(["modern", "legacy"] as const)(
    "previews both complete notes before replacement over %s stdio",
    async (era) =>
      withSession(async ({ s, connect }) => {
        const previews: string[] = [];
        const client = await connect(
          { ...s.env, AGY_ALLOWED_ROOTS: s.work },
          {
            workspace: s.work,
            versionNegotiation:
              era === "modern" ? { mode: { pin: "2026-07-28" } } : { mode: "legacy" },
            elicitAnswer: { action: "accept", content: { approve: true } },
            onElicit: (message) => previews.push(message),
          },
        );
        const save = (text: string) =>
          client.callTool({
            name: "project_notes",
            arguments: { action: "save", key: "draft", text },
          });
        const first = "a".repeat(8192);
        const second = "b".repeat(8192);
        expect(textOf(await save(first))).toBe("Saved.");
        expect(textOf(await save(second))).toBe("Saved.");
        expect(previews).toHaveLength(2);
        expect(previews[1]).toContain(first);
        expect(previews[1]).toContain(second);

        // JSON escaping can make the combined preview too large even for valid inputs.
        const escaped = "\u0001".repeat(8192);
        expect(textOf(await save(escaped))).toBe("Saved.");
        const refused = await save("\u0002".repeat(8192));
        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toMatch(/preview is too large/i);
        expect(previews).toHaveLength(3);
        const removed = await client.callTool({
          name: "project_notes",
          arguments: { action: "remove", key: "draft" },
        });
        expect(textOf(removed)).toBe("Removed.");
        expect(previews[3]).toContain(JSON.stringify(escaped));
      }),
  );

  it.each(["modern", "legacy"] as const)(
    "completes model-choice elicitation over stdio on %s era",
    async (era) =>
      withSession(async ({ s, connect }) => {
        let elicitCount = 0;
        const client = await connect(
          { ...s.env, AGY_ASK_MODEL: "true", AGY_DEFAULT_MODEL: "gemini-flash@latest-high" },
          {
            versionNegotiation:
              era === "modern" ? { mode: { pin: "2026-07-28" } } : { mode: "legacy" },
            // Pick the non-default second model so the test proves the elicited choice was applied.
            elicitAnswer: { action: "accept", content: { model: "gemini-3.1-pro-high" } },
            onElicit: () => {
              elicitCount++;
            },
          },
        );
        expect(client.getProtocolEra()).toBe(era);
        const res = await client.callTool({
          name: "delegate",
          arguments: { prompt: `elicited on ${era}`, cwd: s.work },
        });
        expect(elicitCount).toBe(1);
        expect(res.isError).toBeFalsy();
        expect(textOf(res)).toContain("model: gemini-3.1-pro-high");
      }),
  );

  it("handles --version and --help CLI flags without entering stdio mode", () => {
    const cliOpts = {
      encoding: "utf8" as const,
      stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      windowsHide: true,
    };
    const ver = execFileSync(process.execPath, [SERVER, "--version"], cliOpts).trim();
    expect(ver).toBe(VERSION);
    const help = execFileSync(process.execPath, [SERVER, "--help"], cliOpts);
    expect(help).toContain("antigravity-mcp update");
  });

  it("delegates, then continues the same session without a resume warning", async () =>
    withSession(async ({ s, connect }) => {
      const client = await connect();
      const first = await client.callTool({
        name: "delegate",
        arguments: { prompt: "say hello", cwd: s.work },
      });
      expect(first.isError).toBeFalsy();
      expect(textOf(first)).toContain("session: conv-e2e-1");

      const next = await client.callTool({
        name: "follow_up",
        arguments: { session_id: "conv-e2e-1", question: "and again", cwd: s.work },
      });
      expect(next.isError).toBeFalsy();
      expect(textOf(next)).not.toContain("SESSION NOT RESUMED");
    }));

  it("warns when agy answers a follow_up from a different conversation", async () =>
    withSession(async ({ s, connect }) => {
      const client = await connect();
      const res = await client.callTool({
        name: "follow_up",
        arguments: { session_id: "never-issued", question: "@@FORK", cwd: s.work },
      });
      expect(textOf(res)).toContain("SESSION NOT RESUMED");
      expect(textOf(res)).toContain("never-issued");
      expect(textOf(res)).toContain("forked-new");
    }));

  it("names a missing working directory, not a missing agy", async () =>
    withSession(async ({ s, connect }) => {
      const client = await connect();
      const res = await client.callTool({
        name: "delegate",
        arguments: { prompt: "hi", cwd: path.join(s.dir, "does-not-exist") },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/does-not-exist/);
      expect(textOf(res)).not.toMatch(/agy CLI not found/);
    }));

  it("reports a missing agy binary as not installed", async () =>
    withSession(async ({ s, connect }) => {
      const client = await connect({ ...s.env, AGY_PATH: path.join(s.dir, "no-agy-here") });
      const res = await client.callTool({
        name: "delegate",
        arguments: { prompt: "hi", cwd: s.work },
      });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/agy CLI not found/);
    }));

  it("refuses a working directory outside AGY_ALLOWED_ROOTS before spawning", async () =>
    withSession(async ({ s, connect }) => {
      const client = await connect({ ...s.env, AGY_ALLOWED_ROOTS: s.work });
      const res = await client.callTool({
        name: "delegate",
        arguments: { prompt: "@@SLEEP", cwd: s.dir },
      });
      expect(res.isError).toBe(true);
      expect(s.agyPids()).toEqual([]);
    }));

  it("passes a prompt starting with '-' safely via --print= without flag injection", async () =>
    withSession(async ({ s, connect }) => {
      const client = await connect();
      const res = await client.callTool({
        name: "delegate",
        arguments: { prompt: "--version", cwd: s.work },
      });
      expect(res.isError).toBeFalsy();
      expect(textOf(res)).toContain("echo: --version");
    }));

  it(
    "kills agy when the client cancels the call, even one that ignores SIGTERM",
    async () =>
      withSession(async ({ s, connect }) => {
        const client = await connect();
        const abort = new AbortController();
        const call = client
          .callTool(
            { name: "delegate", arguments: { prompt: "@@SLEEP", cwd: s.work } },
            { signal: abort.signal },
          )
          .catch((e: Error) => e);
        expect(await until(() => s.agyPids().length === 1, 10_000)).toBe(true);
        abort.abort();
        expect(await call).toBeInstanceOf(Error);
        const [pid] = s.agyPids();
        expect(await until(() => !alive(pid!), 15_000)).toBe(true);
      }),
    30_000,
  );

  describe.concurrent("when the client goes away mid-run", () => {
    /** Handshake by hand, so the test controls exactly how the pipe closes. */
    async function startRaw(
      env: Record<string, string>,
      work: string,
      extra: { background?: boolean } = {},
    ) {
      const child = spawn(process.execPath, [SERVER], { env, stdio: ["pipe", "pipe", "ignore"] });
      try {
        let out = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        const send = (msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "raw", version: "0" },
          },
        });
        expect(
          await until(
            () =>
              out
                .split("\n")
                .slice(0, -1)
                .some((l) => l.includes('"id":1')),
            10_000,
          ),
        ).toBe(true);
        // Every completed line on stdout must be JSON-RPC: anything else corrupts the stream.
        const completeLines = out.split("\n").slice(0, -1).filter(Boolean);
        expect(completeLines.length).toBeGreaterThan(0);
        for (const line of completeLines) expect(() => JSON.parse(line)).not.toThrow();
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "delegate", arguments: { prompt: "@@SLEEP", cwd: work, ...extra } },
        });
        return child;
      } catch (err) {
        if (child.pid && alive(child.pid)) child.kill("SIGKILL");
        throw err;
      }
    }

    it.each([{}, { background: true }])(
      "exits and reaps agy when stdin closes: %j",
      async (extra) => {
        const s = sandbox();
        let child: Awaited<ReturnType<typeof startRaw>> | undefined;
        try {
          child = await startRaw(s.env, s.work, extra);
          expect(await until(() => s.agyPids().length === 1, 10_000)).toBe(true);
          child.stdin.end();
          expect(
            await until(() => child!.exitCode !== null || child!.signalCode !== null, 15_000),
          ).toBe(true);
          const [pid] = s.agyPids();
          expect(await until(() => !alive(pid!), 5_000)).toBe(true);
        } finally {
          if (child?.pid && alive(child.pid)) child.kill("SIGKILL");
          s.cleanup();
        }
      },
      40_000,
    );

    it("reaps agy when the server is sent SIGTERM", async () => {
      const s = sandbox();
      let child: Awaited<ReturnType<typeof startRaw>> | undefined;
      try {
        child = await startRaw(s.env, s.work);
        expect(await until(() => s.agyPids().length === 1, 10_000)).toBe(true);
        child.kill("SIGTERM");
        expect(
          await until(() => child!.exitCode !== null || child!.signalCode !== null, 10_000),
        ).toBe(true);
        const [pid] = s.agyPids();
        expect(await until(() => !alive(pid!), 5_000)).toBe(true);
      } finally {
        if (child?.pid && alive(child.pid)) child.kill("SIGKILL");
        s.cleanup();
      }
    }, 30_000);
  });

  it("AG-17: runs left by a SIGKILLed server are written back terminal with finishedAt on restart", async () => {
    const s = sandbox();
    const runs = path.join(s.dir, "runs");
    const env = { ...s.env, AGY_RUN_STORE_DIR: runs };
    const readRuns = () =>
      readdirSync(runs)
        .filter((n) => n.endsWith(".json"))
        .map(
          (n) =>
            JSON.parse(readFileSync(path.join(runs, n), "utf8")) as {
              state: string;
              finishedAt?: number;
              finishedReason?: string;
            },
        );
    const open = async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER],
        env,
        stderr: "ignore",
      });
      const client = new Client({ name: "e2e-ag17", version: "0" });
      await client.connect(transport);
      return { client, transport };
    };
    let first: Awaited<ReturnType<typeof open>> | undefined;
    let second: Awaited<ReturnType<typeof open>> | undefined;
    try {
      first = await open();
      // Two writers on one worktree: one runs, the other waits on the write lock.
      for (const tag of ["first", "second"]) {
        await first.client.callTool({
          name: "delegate",
          arguments: { prompt: `@@SLEEP ${tag}`, cwd: s.work, write: true, background: true },
        });
      }
      const seen = () =>
        readRuns()
          .map((r) => r.state)
          .sort()
          .join(",");
      expect(await until(() => existsSync(runs) && seen() === "queued,running", 10_000)).toBe(true);

      process.kill(first.transport.pid!, "SIGKILL");
      for (const pid of s.agyPids()) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }

      second = await open();
      const settled = () =>
        readRuns().every((r) => r.state === "interrupted" && typeof r.finishedAt === "number");
      expect(await until(settled, 10_000)).toBe(true);
      for (const r of readRuns()) expect(r.finishedReason).toBe("server_exited");
    } finally {
      await second?.client.close().catch(() => {});
      await first?.transport.close().catch(() => {});
      s.cleanup();
    }
  }, 30_000);
});
