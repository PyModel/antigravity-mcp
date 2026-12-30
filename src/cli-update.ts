import { execFile, type spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  resolveWindowsSystemRoot,
  runWithTreeTimeout,
  type SignalAgyProcessDeps,
} from "./agy-process.js";
import { loadConfig } from "./config.js";
import { cacheDir } from "./cooldown-store.js";
import { SERVER_NAME, SERVER_TITLE } from "./identity.js";
import {
  DEFAULT_REGISTRY,
  PACKAGE_NAME,
  checkForUpdate,
  detectInstallKind,
  fetchRegistryResponse,
  formatUpdateStatusLine,
  isValidSemver,
  readBoundedText,
  resolveRegistryUrl,
  type InstallKind,
} from "./update.js";

const execFileAsync = promisify(execFile);
const STALE_LOCK_MS = 10 * 60 * 1000;
const STALE_RECLAIM_MS = 60 * 1000;
const ATTESTATION_TIMEOUT_MS = 10_000;
const MAX_ATTESTATION_BYTES = 1024 * 1024;
const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
const NPM_SAFE_FLAGS = ["--ignore-scripts", "--no-audit", "--no-fund"] as const;

export const EXPECTED_PROVENANCE_BUILD_TYPE =
  "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1";
export const EXPECTED_PROVENANCE_BUILDER = "https://github.com/actions/runner/github-hosted";
export const EXPECTED_PROVENANCE_REPO = "https://github.com/PyModel/antigravity-mcp";
export const EXPECTED_PROVENANCE_WORKFLOW = ".github/workflows/release.yml";

export interface UpdateCliOptions {
  checkOnly: boolean;
  now: boolean;
  major: boolean;
  syncSkills: boolean;
  verifySignatures: boolean;
  help: boolean;
}

const FLAG_MAP: Record<string, keyof UpdateCliOptions> = {
  "--check": "checkOnly",
  "--now": "now",
  "--major": "major",
  "--sync-skills": "syncSkills",
  "--no-verify": "verifySignatures",
  "--help": "help",
  "-h": "help",
};

export function parseUpdateArgs(args: readonly string[]): UpdateCliOptions {
  const opts: UpdateCliOptions = {
    checkOnly: false,
    now: false,
    major: false,
    syncSkills: false,
    verifySignatures: true,
    help: false,
  };
  for (const arg of args) {
    const key = FLAG_MAP[arg];
    if (!key) throw new Error(`unknown argument: ${arg}`);
    opts[key] = arg !== "--no-verify";
  }
  return opts;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<ExecResult>;

const CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const CMD_SAFE_ARG_RE = /^[A-Za-z0-9._:@/\\-]+$/;

function quoteCmdToken(token: string, forceQuote: boolean): string {
  if (/[\0\r\n]/.test(token)) {
    throw new Error("Command argument contains an unsupported control character.");
  }
  if (token.includes('"') || token.includes("%")) {
    throw new Error(
      "Command argument contains '\"' or '%' which cannot be safely passed to a Windows .cmd shim.",
    );
  }
  if (!forceQuote && token.length > 0 && !token.endsWith("\\") && CMD_SAFE_ARG_RE.test(token)) {
    return token;
  }
  const escaped = token.replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Resolves a command for `execFile` on Windows Node 20.12+/24+, where spawning
 * `.cmd`/`.bat` shims directly throws `EINVAL`. Prefers invoking `npm-cli.js`
 * under `node.exe` when present alongside `process.execPath`, falling back to
 * `cmd.exe /d /s /c` with strict argument quoting.
 */
export function resolveExecInvocation(
  cmd: string,
  args: readonly string[],
  deps: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (p: string) => boolean;
  } = {},
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32" || !CMD_SHIM_RE.test(cmd)) {
    return { file: cmd, args: [...args] };
  }
  const execPath = deps.execPath ?? process.execPath;
  const exists = deps.exists ?? existsSync;
  if (path.win32.basename(cmd).toLowerCase() === "npm.cmd") {
    const npmCli = path.win32.join(
      path.win32.dirname(execPath),
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    );
    if (exists(npmCli)) {
      return { file: execPath, args: [npmCli, ...args] };
    }
  }
  const systemRoot = resolveWindowsSystemRoot(deps.env ?? process.env);
  const cmdExe = path.win32.join(systemRoot, "System32", "cmd.exe");
  const commandLine = `"${[quoteCmdToken(cmd, true), ...args.map((a) => quoteCmdToken(a, false))].join(" ")}"`;
  return {
    file: cmdExe,
    args: ["/d", "/v:off", "/s", "/c", commandLine],
    windowsVerbatimArguments: true,
  };
}

export interface ExecuteCommandDeps {
  platform?: NodeJS.Platform;
  execPath?: string;
  exists?: (p: string) => boolean;
  spawnFn?: typeof spawn;
  execFileFn?: typeof execFile;
  runTaskkill?: SignalAgyProcessDeps["runTaskkill"];
}

/**
 * Executes a self-update command: direct `execFile` for POSIX and the adjacent
 * `npm-cli.js` path, and `spawn` + tree kill on timeout for the Windows `cmd.exe` fallback.
 */
export async function executeCommand(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
  deps: ExecuteCommandDeps = {},
): Promise<ExecResult> {
  const resolved = resolveExecInvocation(cmd, args, {
    ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    ...(deps.execPath !== undefined ? { execPath: deps.execPath } : {}),
    ...(deps.exists !== undefined ? { exists: deps.exists } : {}),
    env: opts.env,
  });
  if (resolved.windowsVerbatimArguments) {
    return runWithTreeTimeout(
      resolved.file,
      resolved.args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeoutMs: opts.timeoutMs ?? 120_000,
        windowsVerbatimArguments: true,
        label: cmd,
      },
      {
        ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
        ...(deps.spawnFn ? { spawnFn: deps.spawnFn } : {}),
        ...(deps.runTaskkill ? { runTaskkill: deps.runTaskkill } : {}),
      },
    );
  }
  const execOpts = {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeoutMs ?? 120_000,
    encoding: "utf8" as const,
    windowsHide: true,
  };
  if (!deps.execFileFn) {
    const { stdout, stderr } = await execFileAsync(resolved.file, resolved.args, execOpts);
    return { stdout, stderr };
  }
  return new Promise<ExecResult>((resolve, reject) => {
    deps.execFileFn!(resolved.file, resolved.args, execOpts, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const defaultRunCommand: RunCommand = (cmd, args, opts) => executeCommand(cmd, args, opts);

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
function abortUnverified(reason: string): never {
  throw new Error(
    `Aborted before global install: ${reason}. Pass --no-verify only if you explicitly accept an unverified release.`,
  );
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonObj(
  raw: string,
  label: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  try {
    const v: unknown = JSON.parse(raw);
    return isPlainObj(v) ? { ok: true, value: v } : fail(`${label} did not return a JSON object`);
  } catch {
    return fail(`${label} returned invalid JSON`);
  }
}

export interface VerifiedAttestationRecord {
  name?: string;
  version?: string;
  attestationBundles?: Array<{
    predicateType?: string;
    bundle?: { dsseEnvelope?: { payload?: string } };
  }>;
}

const VERIFIED_NPM_PROXY_ENV_KEYS = new Set([
  "npm_config_proxy",
  "npm_config_https_proxy",
  "npm_config_noproxy",
]);

/** Strips all npm_config_* env overrides except network proxies on the verified path. */
export function sanitizeVerifiedNpmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower.startsWith("npm_config_") && !VERIFIED_NPM_PROXY_ENV_KEYS.has(lower)) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

/** Validates the npm 10/11/12 JSON contract of `npm audit signatures --json`. */
export function verifySignatureAuditJson(
  rawJson: string,
): { ok: true; verified?: VerifiedAttestationRecord[] } | { ok: false; reason: string } {
  const parsed = parseJsonObj(rawJson, "npm audit signatures");
  if (!parsed.ok) return parsed;
  const doc = parsed.value;
  if (!Array.isArray(doc.invalid) || !Array.isArray(doc.missing))
    return fail("npm audit signatures output is missing expected invalid/missing arrays");
  if (doc.invalid.length > 0)
    return fail(`npm audit signatures found ${doc.invalid.length} invalid signature(s)`);
  if (doc.missing.length > 0)
    return fail(`npm audit signatures found ${doc.missing.length} unsigned package(s)`);
  if (doc.verified !== undefined && !Array.isArray(doc.verified))
    return fail("npm audit signatures returned malformed verified attestations list");
  return {
    ok: true,
    ...(Array.isArray(doc.verified)
      ? { verified: doc.verified as VerifiedAttestationRecord[] }
      : {}),
  };
}

/** Validates all staged lockfile origins/integrities and extracts the target sha512 hex digest. */
export function extractStagedPackageIntegrity(
  lockfileJson: string,
  expectedVersion: string,
  pkgName: string = PACKAGE_NAME,
  expectedRegistry: string = DEFAULT_REGISTRY,
): { ok: true; sha512Hex: string } | { ok: false; reason: string } {
  const parsed = parseJsonObj(lockfileJson, "staged package-lock.json");
  if (!parsed.ok) return parsed;
  const packages = parsed.value.packages;
  if (!isPlainObj(packages)) return fail("staged lockfile is missing packages map");
  const prefix = `${expectedRegistry.replace(/\/+$/, "")}/`;
  for (const [key, pkg] of Object.entries(packages)) {
    if (key === "") continue;
    if (!isPlainObj(pkg)) return fail(`staged lockfile entry for ${key} is not an object`);
    if (typeof pkg.resolved !== "string" || !pkg.resolved.startsWith(prefix))
      return fail(
        `staged lockfile resolved ${key} from unexpected source "${String(pkg.resolved ?? "missing")}" (expected ${prefix})`,
      );
    if (typeof pkg.integrity !== "string" || !pkg.integrity.startsWith("sha512-"))
      return fail(`staged lockfile is missing a sha512 integrity hash for ${key}`);
  }
  const entry = packages[`node_modules/${pkgName}`];
  if (!isPlainObj(entry)) return fail(`staged lockfile is missing ${pkgName}`);
  if (entry.version !== expectedVersion)
    return fail(
      `staged lockfile resolved ${pkgName}@${String(entry.version)}, expected ${expectedVersion}`,
    );
  const raw = Buffer.from((entry.integrity as string).slice(7), "base64");
  return raw.length === 64
    ? { ok: true, sha512Hex: raw.toString("hex") }
    : fail("staged lockfile sha512 integrity hash has unexpected length");
}

/** Validates npm's SLSA v1 attestation payload against staged sha512 + builder + repo + workflow. */
export function verifySlsaAttestation(
  rawJson: string,
  expectedVersion: string,
  expectedSha512Hex: string,
  expectedRepo: string = EXPECTED_PROVENANCE_REPO,
  expectedWorkflow: string = EXPECTED_PROVENANCE_WORKFLOW,
  pkgName: string = PACKAGE_NAME,
): { ok: true; repository: string; workflowPath: string } | { ok: false; reason: string } {
  const parsed = parseJsonObj(rawJson, "npm attestations endpoint");
  if (!parsed.ok) return parsed;
  const atts = parsed.value.attestations;
  if (!Array.isArray(atts))
    return fail(`${pkgName}@${expectedVersion} is missing a SLSA provenance attestation`);
  const slsaAtt = atts.find(
    (a): a is Record<string, unknown> => isPlainObj(a) && a.predicateType === SLSA_PREDICATE_TYPE,
  );
  const bundle = isPlainObj(slsaAtt?.bundle) ? slsaAtt.bundle : undefined;
  const dsse = isPlainObj(bundle?.dsseEnvelope) ? bundle.dsseEnvelope : undefined;
  const b64 = typeof dsse?.payload === "string" ? dsse.payload : "";
  if (!b64) return fail(`${pkgName}@${expectedVersion} is missing a SLSA provenance attestation`);
  const parsedPayload = parseJsonObj(
    Buffer.from(b64, "base64").toString("utf8"),
    "SLSA provenance payload",
  );
  if (!parsedPayload.ok) return parsedPayload;
  const decoded = parsedPayload.value;
  if (decoded._type !== IN_TOTO_STATEMENT_TYPE)
    return fail(`provenance statement _type mismatch: got "${String(decoded._type ?? "missing")}"`);
  if (decoded.predicateType !== SLSA_PREDICATE_TYPE)
    return fail(
      `provenance payload predicateType mismatch: got "${String(decoded.predicateType ?? "missing")}"`,
    );
  const subjects = decoded.subject;
  if (!Array.isArray(subjects))
    return fail(`provenance subject does not match ${pkgName}@${expectedVersion}`);
  const purls = [
    `pkg:npm/${pkgName.replace(/^@/, "%40")}@${expectedVersion}`,
    `pkg:npm/${pkgName}@${expectedVersion}`,
  ];
  const subject = subjects.find(
    (s): s is Record<string, unknown> =>
      isPlainObj(s) && typeof s.name === "string" && purls.includes(s.name),
  );
  if (!subject) return fail(`provenance subject does not match ${pkgName}@${expectedVersion}`);
  const digest = isPlainObj(subject.digest) ? subject.digest : undefined;
  if (
    typeof digest?.sha512 !== "string" ||
    digest.sha512.toLowerCase() !== expectedSha512Hex.toLowerCase()
  )
    return fail("provenance subject sha512 digest does not match staged tarball integrity");
  const predicate = isPlainObj(decoded.predicate) ? decoded.predicate : undefined;
  const buildDef = isPlainObj(predicate?.buildDefinition) ? predicate.buildDefinition : undefined;
  if (buildDef?.buildType !== EXPECTED_PROVENANCE_BUILD_TYPE)
    return fail(`provenance buildType mismatch: got "${String(buildDef?.buildType ?? "missing")}"`);
  const runDetails = isPlainObj(predicate?.runDetails) ? predicate.runDetails : undefined;
  const builder = isPlainObj(runDetails?.builder) ? runDetails.builder : undefined;
  if (builder?.id !== EXPECTED_PROVENANCE_BUILDER)
    return fail(`provenance builder mismatch: got "${String(builder?.id ?? "missing")}"`);
  const extParams = isPlainObj(buildDef.externalParameters)
    ? buildDef.externalParameters
    : undefined;
  const wf = isPlainObj(extParams?.workflow) ? extParams.workflow : undefined;
  if (wf?.repository !== expectedRepo)
    return fail(
      `provenance repository mismatch: got "${String(wf?.repository ?? "missing")}", expected "${expectedRepo}"`,
    );
  if (wf?.path !== expectedWorkflow)
    return fail(
      `provenance workflow mismatch: got "${String(wf?.path ?? "missing")}", expected "${expectedWorkflow}"`,
    );
  return { ok: true, repository: wf.repository as string, workflowPath: wf.path as string };
}

async function readLockOwnerFile(
  ownerFile: string,
): Promise<{ token?: string; createdAt?: number } | null> {
  try {
    const o = JSON.parse(await readFile(ownerFile, "utf8")) as Record<string, unknown>;
    return {
      ...(typeof o.token === "string" ? { token: o.token } : {}),
      ...(typeof o.createdAt === "number" && Number.isFinite(o.createdAt)
        ? { createdAt: o.createdAt }
        : {}),
    };
  } catch {
    return null;
  }
}

/** Ownership-safe directory lock with atomic serialized stale-lock recovery. */
export async function withUpdateLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  opts: { staleLockMs?: number; now?: () => number } = {},
): Promise<T> {
  const staleLockMs = opts.staleLockMs ?? STALE_LOCK_MS;
  const nowFn = opts.now ?? (() => Date.now());
  const token = randomUUID();
  const ownerName = `owner.${token}`;
  const ownerFile = path.join(lockDir, ownerName);
  const busy = () =>
    new Error(
      `another ${SERVER_NAME} update is in progress (lock: ${lockDir}); wait or remove it if stale`,
    );

  await mkdir(path.dirname(lockDir), { recursive: true });
  const tryAcquire = async (): Promise<void> => {
    await mkdir(lockDir);
    try {
      await writeFile(ownerFile, JSON.stringify({ token, pid: process.pid, createdAt: nowFn() }), {
        encoding: "utf8",
        flag: "wx",
      });
      const entries = await readdir(lockDir);
      if (entries.length !== 1 || entries[0] !== ownerName) {
        await unlink(ownerFile).catch(() => {});
        await rmdir(lockDir).catch(() => {});
        throw busy();
      }
    } catch (err) {
      await unlink(ownerFile).catch(() => {});
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw busy();
      await rmdir(lockDir).catch(() => {});
      throw err;
    }
  };
  const acquireOrBusy = () =>
    tryAcquire().catch((e) => {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw busy();
      throw e;
    });

  try {
    await tryAcquire();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const reclaimDir = `${lockDir}.reclaim`;
    let gotReclaim = false;
    try {
      await mkdir(reclaimDir);
      gotReclaim = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (nowFn() - (await stat(reclaimDir)).mtimeMs > STALE_RECLAIM_MS) {
          const dead = `${reclaimDir}.dead.${token}`;
          await rename(reclaimDir, dead);
          await rm(dead, { recursive: true, force: true }).catch(() => {});
          await mkdir(reclaimDir);
          gotReclaim = true;
        }
      } catch {
        // Another contender won atomic reclaim or holds it live.
      }
    }
    if (!gotReclaim) throw busy();
    try {
      const [info, entries] = await Promise.all([
        stat(lockDir).catch(() => null),
        readdir(lockDir).catch(() => null),
      ]);
      if (info && entries) {
        if (entries.length === 0) {
          if (nowFn() - info.mtimeMs <= staleLockMs) throw busy();
          // Non-recursive rmdir fails with ENOTEMPTY if a replacement owner file appeared.
          await rmdir(lockDir).catch((e) => {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw busy();
          });
        } else {
          const staleFiles: string[] = [];
          for (const entry of entries) {
            if (!entry.startsWith("owner.")) throw busy();
            const entryPath = path.join(lockDir, entry);
            const [entryStat, owner] = await Promise.all([
              stat(entryPath).catch(() => null),
              readLockOwnerFile(entryPath),
            ]);
            if (!entryStat) throw busy();
            const touched = Math.max(info.mtimeMs, owner?.createdAt ?? entryStat.mtimeMs);
            if (nowFn() - touched <= staleLockMs) throw busy();
            staleFiles.push(entryPath);
          }
          // Unlink only the exact verified stale owner file(s). If any returns ENOENT,
          // the stale lock was already released (and possibly replaced) — skip rmdir.
          let allUnlinkedByUs = true;
          for (const filePath of staleFiles) {
            try {
              await unlink(filePath);
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                allUnlinkedByUs = false;
              } else {
                throw busy();
              }
            }
          }
          if (allUnlinkedByUs) {
            // Non-recursive rmdir preserves any replacement lock with a live owner.* file.
            await rmdir(lockDir).catch((e) => {
              if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw busy();
            });
          }
        }
      }
      await acquireOrBusy();
    } finally {
      await rmdir(reclaimDir).catch(() => {});
    }
  }

  try {
    return await fn();
  } finally {
    const removedOwn = await unlink(ownerFile).then(
      () => true,
      () => false,
    );
    if (removedOwn) await rmdir(lockDir).catch(() => {});
  }
}

export interface RunUpdateCliDeps {
  currentVersion: string;
  env?: Record<string, string | undefined>;
  installKind?: InstallKind;
  packageRoot?: string;
  fetchFn?: typeof fetch;
  runCmd?: RunCommand;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: number;
}

export function formatCliHelp(version: string): string {
  return [
    `${SERVER_TITLE} (${PACKAGE_NAME}@${version})`,
    "",
    "Usage:",
    `  ${SERVER_NAME}                              Start the MCP stdio server (MCP 2026-07-28 & 2025-11-25)`,
    `  ${SERVER_NAME} daemon <command>             Manage the persistent local daemon (status|start|stop|run)`,
    `  ${SERVER_NAME} update [options]             Check for or install a verified npm update`,
    `  ${SERVER_NAME} workspace <absolute-dir>    Serve MCP with project and configured service tools over stdio`,
    `  ${SERVER_NAME} pi-mcp-config <cli|roam> [--workspace absolute-dir]  Print a Pi MCP configuration for this installation`,
    `  ${SERVER_NAME} pi-login                     Sign in to Antigravity for the Pi model picker`,
    `  ${SERVER_NAME} prepare-rollback             Reconcile cleared quota records before downgrade (stop all bridges first)`,
    `  ${SERVER_NAME} --version                    Print the installed version`,
    `  ${SERVER_NAME} --help                       Show this help message`,
    "",
    "Update options:",
    "  --check         Check npm and report status without modifying anything",
    "  --now           Bypass the 24-hour supply-chain release-age cooldown",
    "  --major         Allow upgrading across a breaking major version",
    "  --sync-skills   Re-sync non-symlinked bundled skills after updating",
    "  --no-verify     Skip pre-install npm signature & Sigstore provenance verification",
  ].join("\n");
}

/** Derives the npm global prefix containing an installed package root, when recognizable. */
export function deriveGlobalPrefix(
  packageRoot: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const isWin = platform === "win32";
  const isUnc = isWin && /^[\\/]{2}[^\\/]/.test(packageRoot);
  const normalized = isWin
    ? (isUnc ? "//" : "") +
      (isUnc ? packageRoot.replace(/^[\\/]+/, "") : packageRoot)
        .replace(/\\/g, "/")
        .replace(/\/+/g, "/")
    : packageRoot.replace(/\/+/g, "/");
  const markers = isWin ? ["/node_modules/"] : ["/lib/node_modules/", "/node_modules/"];
  for (const marker of markers) {
    const idx = normalized.lastIndexOf(marker);
    if (idx !== -1) {
      const prefix = normalized.slice(0, idx);
      if (!prefix) return isWin ? undefined : "/";
      if (isUnc && !/^\/\/[^/]+\/[^/]+(?:\/|$)/.test(prefix)) return undefined;
      if (!isWin) return prefix.startsWith("/") ? prefix : undefined;
      const winPrefix = /^[A-Za-z]:$/.test(prefix) ? `${prefix}\\` : path.win32.normalize(prefix);
      return path.win32.isAbsolute(winPrefix) ? winPrefix : undefined;
    }
  }
  return undefined;
}

async function installVerified(
  npmBin: string,
  spec: string,
  targetVersion: string,
  currentVersion: string,
  registry: string,
  env: NodeJS.ProcessEnv,
  runCmd: RunCommand,
  fetchFn: typeof fetch,
  out: (line: string) => void,
  derivedPrefix?: string,
): Promise<string | undefined> {
  const stageDir = await mkdtemp(path.join(tmpdir(), `${SERVER_NAME}-verify-`));
  const stageCache = path.join(stageDir, ".npm-cache");
  // Two distinct empty config files prevent npm's double-loading error while blocking
  // ~/.npmrc and /etc/npmrc scoped-registry overrides on the verified path.
  const userRc = path.join(stageDir, ".user-npmrc");
  const globalRc = path.join(stageDir, ".global-npmrc");
  const rcFlags = ["--userconfig", userRc, "--globalconfig", globalRc];
  const verifiedEnv = sanitizeVerifiedNpmEnv(env);
  try {
    out(`Staging ${spec} in an isolated directory to verify signatures and provenance...`);
    await Promise.all([
      writeFile(
        path.join(stageDir, "package.json"),
        '{"name":"antigravity-mcp-verify-stage","private":true}\n',
        "utf8",
      ),
      writeFile(userRc, "", "utf8"),
      writeFile(globalRc, "", "utf8"),
    ]);
    await runCmd(
      npmBin,
      [
        "install",
        "--location=project",
        "--package-lock",
        "--omit=dev",
        ...NPM_SAFE_FLAGS,
        ...rcFlags,
        "--registry",
        registry,
        "--cache",
        stageCache,
        spec,
      ],
      {
        cwd: stageDir,
        env: verifiedEnv,
      },
    );
    let auditJson: string;
    try {
      ({ stdout: auditJson } = await runCmd(
        npmBin,
        [
          "audit",
          "signatures",
          "--json",
          "--include-attestations",
          ...rcFlags,
          "--registry",
          registry,
        ],
        {
          cwd: stageDir,
          env: verifiedEnv,
          timeoutMs: 45_000,
        },
      ));
    } catch (err) {
      // Real npm exits 1 when invalid/missing signatures exist after writing JSON to stdout.
      const outJson = (err as { stdout?: unknown }).stdout;
      if (typeof outJson === "string" && outJson.trim()) {
        const failedSig = verifySignatureAuditJson(outJson);
        if (!failedSig.ok) abortUnverified(failedSig.reason);
      }
      throw err;
    }
    const sig = verifySignatureAuditJson(auditJson);
    if (!sig.ok) abortUnverified(sig.reason);
    const integrity = extractStagedPackageIntegrity(
      await readFile(path.join(stageDir, "package-lock.json"), "utf8"),
      targetVersion,
      PACKAGE_NAME,
      registry,
    );
    if (!integrity.ok) throw new Error(`Aborted before global install: ${integrity.reason}.`);
    let attestationJson: string;
    if (sig.verified !== undefined) {
      // npm >=11.12 returns Sigstore-verified attestation bundles directly from audit signatures.
      const record = sig.verified.find(
        (r) => isPlainObj(r) && r.name === PACKAGE_NAME && r.version === targetVersion,
      );
      if (
        !record ||
        !Array.isArray(record.attestationBundles) ||
        !record.attestationBundles.length
      ) {
        abortUnverified(
          `${PACKAGE_NAME}@${targetVersion} was not confirmed in npm's Sigstore-verified attestations`,
        );
      }
      attestationJson = JSON.stringify({ attestations: record.attestationBundles });
    } else {
      const attRes = await fetchRegistryResponse(
        fetchFn,
        `${registry}/-/npm/v1/attestations/${encodeURIComponent(PACKAGE_NAME)}@${targetVersion}`,
        { timeoutMs: ATTESTATION_TIMEOUT_MS, userAgent: `${SERVER_NAME}/${currentVersion}` },
      );
      if (!attRes.ok) {
        await attRes.body?.cancel().catch(() => {});
        abortUnverified(`npm attestations endpoint returned HTTP ${attRes.status}`);
      }
      attestationJson = await readBoundedText(attRes, MAX_ATTESTATION_BYTES);
    }
    const slsa = verifySlsaAttestation(attestationJson, targetVersion, integrity.sha512Hex);
    if (!slsa.ok) abortUnverified(slsa.reason);
    out(`Verified npm signatures and SLSA provenance (${slsa.repository} · ${slsa.workflowPath}).`);
    // Prefer the prefix derived from the invoked package root so multi-Node setups
    // (nvm, fnm, absolute MCP paths) upgrade the running installation rather than
    // creating a shadow copy in a different Node's global prefix.
    let globalPrefix = derivedPrefix;
    if (!globalPrefix) {
      try {
        const { stdout } = await runCmd(npmBin, ["prefix", "-g"], {
          cwd: stageDir,
          env,
          timeoutMs: 15_000,
        });
        if (stdout.trim()) globalPrefix = stdout.trim();
      } catch {
        // Fall back to npm's default global prefix if lookup fails.
      }
    }
    out(`Installing ${spec} globally offline from the audited cache (--ignore-scripts)...`);
    await runCmd(
      npmBin,
      [
        "install",
        "-g",
        ...NPM_SAFE_FLAGS,
        "--offline",
        ...rcFlags,
        ...(globalPrefix ? ["--prefix", globalPrefix] : []),
        "--registry",
        registry,
        "--cache",
        stageCache,
        spec,
      ],
      { cwd: stageDir, env: verifiedEnv },
    );
    return globalPrefix;
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runUpdateCli(
  rawArgs: readonly string[],
  deps: RunUpdateCliDeps,
): Promise<number> {
  const out = deps.stdout ?? ((line) => console.log(line));
  const errOut = deps.stderr ?? ((line) => console.error(line));
  let options: UpdateCliOptions;
  try {
    options = parseUpdateArgs(rawArgs);
  } catch (err) {
    errOut(`${SERVER_NAME} update: ${(err as Error).message}`);
    errOut(`Run \`${SERVER_NAME} update --help\` for usage.`);
    return 2;
  }
  if (options.help) {
    out(formatCliHelp(deps.currentVersion));
    return 0;
  }

  const env = deps.env ?? process.env;
  const procEnv = env as NodeJS.ProcessEnv;
  const cfg = loadConfig(env);
  const packageRoot =
    deps.packageRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const installKind = deps.installKind ?? detectInstallKind(packageRoot, env);
  const fetchFn = deps.fetchFn ?? fetch;

  const status = await checkForUpdate({
    currentVersion: deps.currentVersion,
    cooldownHours: options.now ? 0 : cfg.updateCooldownHours,
    force: true,
    env,
    installKind,
    fetchFn,
    now: deps.now,
  });
  out(`${SERVER_TITLE} ${status.current}`);
  out(formatUpdateStatusLine(status, deps.now));

  if (status.state === "error") return 1;
  if (options.checkOnly || status.state === "current") return 0;
  if (status.state === "cooldown") {
    const overrideFlags = status.major ? "--now --major" : "--now";
    errOut(
      `Refusing to install ${status.latest} before the ${cfg.updateCooldownHours}h cooldown elapses. Re-run with \`${SERVER_NAME} update ${overrideFlags}\` to override.`,
    );
    return 0;
  }
  if (status.state !== "available") return 0;
  if (status.major && !options.major) {
    const retryFlags = options.now ? "--now --major" : "--major";
    errOut(
      `Refusing automatic major upgrade (${status.current} -> ${status.latest}). Review release notes and re-run with \`${SERVER_NAME} update ${retryFlags}\`.`,
    );
    return 0;
  }
  if (installKind !== "global") {
    errOut(
      `Cannot self-update a "${installKind}" installation automatically. Update manually: ${status.upgradeCommand}`,
    );
    return 1;
  }
  if (!isValidSemver(status.latest)) {
    errOut(`Refusing invalid version string: "${status.latest}".`);
    return 1;
  }

  const runCmd = deps.runCmd ?? defaultRunCommand;
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const spec = `${PACKAGE_NAME}@${status.latest}`;

  let skillSyncFailed = false;
  try {
    await withUpdateLock(path.join(cacheDir(env), ".update.lock"), async () => {
      const registry = resolveRegistryUrl(PACKAGE_NAME, env);
      if (options.verifySignatures && registry !== DEFAULT_REGISTRY) {
        throw new Error(
          `Cannot verify npm signatures and Sigstore provenance against custom registry ${registry} ` +
            `(only ${DEFAULT_REGISTRY} is supported). Re-run with --no-verify only if you explicitly trust this registry.`,
        );
      }
      const derivedPrefix = deriveGlobalPrefix(packageRoot);
      let globalPrefix: string | undefined = derivedPrefix;
      if (options.verifySignatures) {
        globalPrefix = await installVerified(
          npmBin,
          spec,
          status.latest,
          deps.currentVersion,
          registry,
          procEnv,
          runCmd,
          fetchFn,
          out,
          derivedPrefix,
        );
      } else {
        out(`Installing ${spec} globally with --no-verify and --ignore-scripts...`);
        await runCmd(
          npmBin,
          [
            "install",
            "-g",
            ...NPM_SAFE_FLAGS,
            ...(derivedPrefix ? ["--prefix", derivedPrefix] : []),
            "--registry",
            registry,
            spec,
          ],
          {
            cwd: tmpdir(),
            env: procEnv,
          },
        );
      }
      out(`Updated ${PACKAGE_NAME} to ${status.latest}. Restart your MCP client to load it.`);
      if (options.syncSkills) {
        let installer = path.join(packageRoot, "scripts", "install-skills.mjs");
        try {
          const prefix =
            globalPrefix ??
            (
              await runCmd(npmBin, ["prefix", "-g"], {
                cwd: tmpdir(),
                env: procEnv,
                timeoutMs: 15_000,
              })
            ).stdout.trim();
          const globalInstaller = path.join(
            prefix,
            process.platform === "win32" ? "node_modules" : path.join("lib", "node_modules"),
            ...PACKAGE_NAME.split("/"),
            "scripts",
            "install-skills.mjs",
          );
          if (existsSync(globalInstaller)) installer = globalInstaller;
        } catch {
          // Fall back to current package's installer if prefix lookup fails.
        }
        out("Syncing bundled skills (symlinks preserved)...");
        try {
          const res = await runCmd(process.execPath, [installer], {
            env: procEnv,
            timeoutMs: 30_000,
          });
          if (res.stdout.trim()) out(res.stdout.trim());
        } catch (syncErr) {
          skillSyncFailed = true;
          errOut(
            `Skill sync failed after updating ${PACKAGE_NAME} to ${status.latest}: ${(syncErr as Error).message}. ` +
              `Run \`${SERVER_NAME}-install-skills --dir <path>\` manually.`,
          );
        }
      }
    });
  } catch (err) {
    errOut(`Update failed: ${(err as Error).message}`);
    return 1;
  }

  return skillSyncFailed ? 1 : 0;
}
