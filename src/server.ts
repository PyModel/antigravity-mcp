import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  type ClientCapabilities,
} from "@modelcontextprotocol/server";
import { probeCapabilities, type Capabilities } from "./capabilities.js";
import { probeConfinement, unavailableConfinement, type Confinement } from "./confine.js";
import { loadConfig, type Config } from "./config.js";
import { cacheDir, FileCooldownStore, legacyCacheDir } from "./cooldown-store.js";
import type { DaemonRuntimeSummary } from "./daemon-protocol.js";
import { configDir, FilePreferenceStore, legacyConfigDir } from "./preferences.js";
import { Delegator } from "./delegation.js";
import type { ClientSession } from "./delegation-types.js";
import { FileFaultLog, faultsFile, type FaultLog } from "./fault-log.js";
import { reapStaleChildren } from "./stale-reaper.js";
import { removeLogDir, sweepStaleLogs } from "./runner-args.js";
import { ModelRegistry, listModels } from "./models.js";
import { CooldownRegistry } from "./quota.js";
import { FileRunStore, runsDir } from "./run-store.js";
import { registerRunResources } from "./mcp-resources.js";
import { TOOLS } from "./tools.js";
import { SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_TITLE } from "./identity.js";
import { VersionDriftMonitor } from "./bridge-identity.js";
import {
  defaultCanonicalSkillsDir,
  defaultSkillTargets,
  formatSkillsStatusLine,
  formatStaleSkillsNotice,
  inspectInstalledSkills,
} from "./skills-status.js";
import { UpdateMonitor } from "./update.js";
import type { HandlerContext } from "./progress.js";
import {
  createToolHandler,
  MODEL_ELICIT_KEY,
  SERVER_CACHE_HINTS,
  SUPPORTED_PROTOCOL_LABEL,
  VERSION,
  type ToolHandlerOptions,
  type ToolResponse,
} from "./server-handlers.js";

export {
  createToolHandler,
  MODEL_ELICIT_KEY,
  SERVER_CACHE_HINTS,
  SUPPORTED_PROTOCOL_LABEL,
  VERSION,
  type ToolHandlerOptions,
  type ToolResponse,
};

/**
 * Resolves a default workspace `cwd` from the client's MCP `roots/list` on
 * legacy 2025-11-25 connections when the client advertises `roots` capability.
 * On stateless MCP 2026-07-28 connections, push `roots/list` is unsupported and
 * omitted `cwd` falls back to `process.cwd()`.
 */
function makeDefaultCwdResolver(server: McpServer, fallbackCwd?: string): () => Promise<string> {
  const defaultDir = () => fallbackCwd ?? process.cwd();
  let cached: string | null | undefined;
  try {
    server.server.setNotificationHandler("notifications/roots/list_changed", () => {
      cached = undefined;
    });
  } catch {
    // Older/custom server shims may not wire notification handlers.
  }
  return async () => {
    if (cached !== undefined) return cached ?? defaultDir();
    const caps = server.server.getClientCapabilities();
    if (!caps?.roots) return defaultDir();
    try {
      const result = await server.server.listRoots(undefined, { timeout: 2_000 });
      const firstFile = result.roots.find((r) => r.uri.startsWith("file://"));
      cached = firstFile ? fileURLToPath(firstFile.uri) : null;
      return cached ?? defaultDir();
    } catch {
      return defaultDir();
    }
  };
}

/** Per-connection context supplied when multiplexing clients over the local daemon (`AG-21`). */
export interface McpClientContext {
  clientCwd?: string;
  clientDepth?: number;
  client?: ClientSession;
  keepAliveOnDisconnect?: boolean;
  isDisconnected?: () => boolean;
  daemonInfo?: () => DaemonRuntimeSummary;
}

export interface ServerRuntime {
  createMcpServer(era?: "modern" | "legacy", clientCtx?: McpClientContext): McpServer;
  shutdown(): void;
  readonly updateMonitor: UpdateMonitor;
  readonly ready: Promise<Delegator>;
  delegator(): Delegator | undefined;
}

export function createServerRuntime(
  env: Record<string, string | undefined> = process.env,
  runtimeOpts: { installSignalHandlers?: boolean; workspace?: boolean } = {},
): ServerRuntime {
  const cfg = loadConfig(env);
  const faultLog = new FileFaultLog(faultsFile(env));
  const runStore = new FileRunStore(cfg.runStoreDir ?? runsDir(env), {
    retentionHours: cfg.runRetentionHours,
    onSaveError: (code) =>
      faultLog.record({
        category: "store_write_error",
        component: "run-store",
        version: VERSION,
        summary: `run records could not be saved (${code})`,
        code,
      }),
  });
  void Promise.resolve().then(() => {
    sweepStaleLogs();
    reapStaleChildren(runStore, {
      onReaped: (rec, pid) =>
        faultLog.record({
          category: "orphan_reaped",
          component: "reaper",
          version: VERSION,
          summary: `reaped orphaned agy child pid ${pid} from ${rec.runId}`,
        }),
    });
  });

  let activeDelegator: Delegator | undefined;
  let stopped = false;

  const updateMonitor = new UpdateMonitor({
    currentVersion: VERSION,
    cooldownHours: cfg.updateCooldownHours,
    updateCheckMode: cfg.updateCheck,
    env,
    onError: (reason) =>
      faultLog.record({
        category: "update_check_error",
        component: "update",
        version: VERSION,
        summary: reason,
      }),
  });

  const confineMode = cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace";
  const probeAbort = new AbortController();
  const ready: Promise<Delegator> = Promise.all([
    probeCapabilities(cfg.agyPath),
    cfg.readOnlyEnforcement === "off"
      ? Promise.resolve(unavailableConfinement("AGY_READ_ONLY_ENFORCEMENT is off"))
      : probeConfinement(process.platform, undefined, confineMode, { signal: probeAbort.signal }),
  ]).then(([caps, confinement]) => {
    if (!confinement.available && cfg.readOnlyEnforcement !== "off") {
      console.error(
        `${SERVER_NAME}: read-only runs cannot be confined here (${confinement.reason}); ` +
          (cfg.readOnlyEnforcement === "require" || cfg.readOnlyEnforcement === "strict"
            ? `AGY_READ_ONLY_ENFORCEMENT=${cfg.readOnlyEnforcement}, so read-only tools will refuse to run.`
            : "they will be watched, not enforced."),
      );
    }
    if (caps.version.startsWith("unknown")) {
      console.error(
        `${SERVER_NAME}: could not probe "${cfg.agyPath}" (${caps.version}). ` +
          `Delegation will run in a degraded mode with no JSON envelope, no denied-action ` +
          `reporting and no structured output. Check AGY_PATH, or install the Antigravity CLI.`,
      );
      faultLog.record({
        category: caps.notInstalled ? "not_installed" : "degraded_probe",
        component: "server",
        version: VERSION,
        summary: `startup capability probe degraded (${caps.version})`,
      });
    } else if (caps.missing.length) {
      console.error(
        `${SERVER_NAME}: agy ${caps.version} does not support ${caps.missing.join(", ")}; ` +
          `those features are disabled for this session.`,
      );
    }
    const delegator = makeDelegatorInstance(cfg, caps, confinement, env, { runStore, faultLog });
    activeDelegator = delegator;
    if (stopped) delegator.shutdown();
    return delegator;
  });

  let unregisterShutdown: () => void = () => {};
  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    unregisterShutdown();
    probeAbort.abort();
    updateMonitor.stop();
    activeDelegator?.shutdown();
    removeLogDir();
  };
  unregisterShutdown =
    runtimeOpts.installSignalHandlers === false ? () => {} : installShutdown(shutdown);

  const versionDrift = new VersionDriftMonitor();
  const skillTargets = defaultSkillTargets(env);
  const canonicalSkillsDir = defaultCanonicalSkillsDir(env);
  const inspectSkills = () =>
    formatSkillsStatusLine(
      inspectInstalledSkills(VERSION, skillTargets, canonicalSkillsDir),
      VERSION,
    );
  const staleSkillsNotice = () =>
    formatStaleSkillsNotice(
      inspectInstalledSkills(VERSION, skillTargets, canonicalSkillsDir),
      VERSION,
    );

  return {
    shutdown,
    updateMonitor,
    ready,
    delegator: () => activeDelegator,
    createMcpServer: (era?: "modern" | "legacy", clientCtx?: McpClientContext) => {
      const server = createMcpServerWithTools(cfg, ready, {
        era,
        workspace: runtimeOpts.workspace,
        updateMonitor,
        versionDrift,
        inspectSkills,
        staleSkillsNotice,
        faultLog,
        clientCtx,
      });
      if (era === "modern") {
        setImmediate(() => {
          if (!stopped) updateMonitor.start();
        });
      } else {
        server.server.oninitialized = () => {
          if (!stopped) updateMonitor.start();
        };
      }
      return server;
    },
  };
}

export async function createServer(): Promise<McpServer> {
  return createServerRuntime().createMcpServer();
}

const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function installShutdown(stop: () => void, proc: NodeJS.Process = process): () => void {
  let done = false;
  const run = (): void => {
    if (done) return;
    done = true;
    try {
      stop();
    } catch {
      // Shutdown must never itself throw on the way out.
    }
  };
  const handlers: Array<[(typeof SHUTDOWN_SIGNALS)[number], () => void]> = [];
  proc.once("exit", run);
  for (const sig of SHUTDOWN_SIGNALS) {
    const handler = () => {
      run();
      proc.removeListener(sig, handler);
      try {
        proc.kill(proc.pid, sig);
      } catch {
        // Windows libuv cannot re-raise every signal (e.g. SIGHUP throws
        // ENOSYS); exit cleanly rather than turning shutdown into an uncaught error.
        proc.exit(1);
      }
    };
    handlers.push([sig, handler]);
    proc.once(sig, handler);
  }
  return () => {
    proc.removeListener("exit", run);
    for (const [sig, handler] of handlers) {
      proc.removeListener(sig, handler);
    }
  };
}

export interface BuildServerOptions {
  workspace?: boolean;
  era?: "modern" | "legacy";
  updateMonitor?: UpdateMonitor;
  versionDrift?: VersionDriftMonitor;
  inspectSkills?: () => string | undefined;
  staleSkillsNotice?: () => string | undefined;
  env?: Record<string, string | undefined>;
  faultLog?: FaultLog;
  clientCtx?: McpClientContext;
}

function makeDelegatorInstance(
  cfg: Config,
  caps: Capabilities,
  confinement: Confinement,
  env: Record<string, string | undefined> = process.env,
  shared?: { runStore?: FileRunStore; faultLog?: FaultLog },
): Delegator {
  return new Delegator(
    cfg,
    new ModelRegistry(() => listModels(cfg.agyPath)),
    caps,
    {
      confinement,
      cooldowns: new CooldownRegistry(new FileCooldownStore(cacheDir(env), legacyCacheDir(env))),
      // A separate directory: the hold is not a model, so it never shows as a cooldown.
      upstreamStore: new FileCooldownStore(join(cacheDir(env), "upstream")),
      preferences: new FilePreferenceStore(configDir(env), legacyConfigDir(env)),
      runStore:
        shared?.runStore ??
        new FileRunStore(cfg.runStoreDir ?? runsDir(env), {
          retentionHours: cfg.runRetentionHours,
        }),
      reprobeCapabilities: () => probeCapabilities(cfg.agyPath),
      ...(shared?.faultLog ? { faultLog: shared.faultLog } : {}),
    },
    env,
  );
}

function clientCapabilitiesFor(
  server: McpServer,
  ctx?: HandlerContext,
): ClientCapabilities | undefined {
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const modern = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return modern ?? server.server.getClientCapabilities();
}

function createMcpServerWithTools(
  cfg: Config,
  delegatorOrReady: Delegator | Promise<Delegator>,
  options: BuildServerOptions,
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION },
    {
      capabilities: { resources: { subscribe: true, listChanged: true } },
      // The workspace inventory depends on private, per-process configuration.
      cacheHints: options.workspace ? undefined : SERVER_CACHE_HINTS,
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  registerRunResources(server, delegatorOrReady, {
    era: options.era,
    redact: cfg.redact,
  });
  const canElicit = (ctx?: HandlerContext): boolean =>
    Boolean(clientCapabilitiesFor(server, ctx)?.elicitation?.form);
  const clientCtx = options.clientCtx;
  const defaultCwd = makeDefaultCwdResolver(server, clientCtx?.clientCwd);
  // In daemon mode multiple clients share UpdateMonitor/VersionDriftMonitor:
  // track announced notices per connection so each client gets its own one-time banner.
  const perConnectionNotices = Boolean(clientCtx?.keepAliveOnDisconnect);
  const seenNotices = new Set<string>();
  const consumeSkillsNotice = options.staleSkillsNotice
    ? () => {
        const notice = options.staleSkillsNotice?.();
        if (!notice) return undefined;
        const key = `skills:${notice}`;
        if (seenNotices.has(key)) return undefined;
        seenNotices.add(key);
        return notice;
      }
    : undefined;
  const consumeHeaderNotice = perConnectionNotices
    ? () => {
        const parts: string[] = [];
        const drift = options.versionDrift?.statusLine();
        if (drift && !seenNotices.has(`drift:${drift}`)) {
          seenNotices.add(`drift:${drift}`);
          parts.push(drift);
        }
        const upd = options.updateMonitor?.status;
        if (upd?.state === "available") {
          const key = `update:${upd.latest}`;
          if (!seenNotices.has(key)) {
            seenNotices.add(key);
            parts.push(
              `update available: v${upd.latest} (running v${VERSION}; run \`${upd.upgradeCommand}\`)`,
            );
          }
        }
        const skills = consumeSkillsNotice?.();
        if (skills) parts.push(skills);
        return parts.join("; ") || undefined;
      }
    : undefined;
  const handlerOpts: ToolHandlerOptions = {
    canElicit,
    updateMonitor: options.updateMonitor,
    ...(options.versionDrift ? { versionDrift: options.versionDrift } : {}),
    ...(consumeHeaderNotice ? { consumeHeaderNotice } : {}),
    ...(!consumeHeaderNotice && consumeSkillsNotice ? { consumeSkillsNotice } : {}),
    inspectSkills: options.inspectSkills,
    defaultCwd,
    ...(clientCtx?.clientCwd ? { clientCwd: clientCtx.clientCwd } : {}),
    faultLog: options.faultLog,
    ...(clientCtx?.clientDepth !== undefined ? { clientDepth: clientCtx.clientDepth } : {}),
    ...(clientCtx?.client ? { client: clientCtx.client } : {}),
    ...(clientCtx?.keepAliveOnDisconnect && clientCtx.isDisconnected
      ? { keepAliveOnDisconnect: clientCtx.isDisconnected }
      : {}),
    ...(clientCtx?.daemonInfo ? { daemonInfo: clientCtx.daemonInfo } : {}),
  };
  for (const tool of TOOLS) {
    const meta = {
      description: tool.description,
      inputSchema: tool.schema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      annotations: tool.annotations,
    };
    if (delegatorOrReady instanceof Promise) {
      const handlerReady = delegatorOrReady.then((d) =>
        createToolHandler(tool, cfg, d, handlerOpts),
      );
      server.registerTool(tool.name, meta, async (args, ctx) =>
        (await handlerReady)(args as Record<string, unknown>, ctx),
      );
    } else {
      const handler = createToolHandler(tool, cfg, delegatorOrReady, handlerOpts);
      server.registerTool(tool.name, meta, (args, ctx) =>
        handler(args as Record<string, unknown>, ctx),
      );
    }
  }
  return server;
}

export function buildServer(
  cfg: Config,
  caps: Capabilities,
  confinement: Confinement = unavailableConfinement("write confinement was not set up"),
  options: BuildServerOptions = {},
): McpServer {
  const delegator = makeDelegatorInstance(cfg, caps, confinement, options.env);
  const unregisterShutdown = installShutdown(() => {
    delegator.shutdown();
    removeLogDir();
  });
  const server = createMcpServerWithTools(cfg, delegator, options);
  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    prevOnClose?.();
    unregisterShutdown();
    delegator.shutdown();
  };
  return server;
}
