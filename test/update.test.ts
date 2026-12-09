import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_REGISTRY,
  FileUpdateCache,
  PACKAGE_NAME,
  UpdateMonitor,
  checkForUpdate,
  compareSemver,
  createCombinedSignal,
  detectInstallKind,
  formatUpdateStatusLine,
  isMajorUpgrade,
  isUpdateCheckSuppressed,
  parseSemver,
  resolveRegistryUrl,
} from "../src/update.js";
import {
  EXPECTED_PROVENANCE_BUILD_TYPE,
  EXPECTED_PROVENANCE_BUILDER,
  EXPECTED_PROVENANCE_REPO,
  EXPECTED_PROVENANCE_WORKFLOW,
  deriveGlobalPrefix,
  extractStagedPackageIntegrity,
  parseUpdateArgs,
  resolveExecInvocation,
  runUpdateCli,
  sanitizeVerifiedNpmEnv,
  verifySignatureAuditJson,
  verifySlsaAttestation,
  withUpdateLock,
  type RunCommand,
} from "../src/cli-update.js";

const temps: string[] = [];
function tempDir(prefix = "agy-upd-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const SAMPLE_TARBALL = Buffer.from("representative-tarball-bytes");
const SAMPLE_SHA512_BUF = createHash("sha512").update(SAMPLE_TARBALL).digest();
const SAMPLE_INTEGRITY = `sha512-${SAMPLE_SHA512_BUF.toString("base64")}`;
const SAMPLE_SHA512_HEX = SAMPLE_SHA512_BUF.toString("hex");

function makeStagedLockfile(
  version = "1.2.0",
  integrity = SAMPLE_INTEGRITY,
  opts: {
    resolved?: string;
    extraPackages?: Record<string, { version: string; integrity: string; resolved: string }>;
  } = {},
): string {
  return JSON.stringify({
    name: "antigravity-mcp-verify-stage",
    lockfileVersion: 3,
    packages: {
      "": { name: "antigravity-mcp-verify-stage" },
      [`node_modules/${PACKAGE_NAME}`]: {
        version,
        integrity,
        resolved:
          opts.resolved ?? `${DEFAULT_REGISTRY}/${PACKAGE_NAME}/-/antigravity-mcp-${version}.tgz`,
      },
      ...opts.extraPackages,
    },
  });
}

function makeAttestationsJson(
  overrides: {
    version?: string;
    sha512?: string;
    statementType?: string;
    buildType?: string;
    builder?: string;
    repo?: string;
    workflow?: string;
    omitSlsa?: boolean;
  } = {},
): string {
  const version = overrides.version ?? "1.2.0";
  const payload = Buffer.from(
    JSON.stringify({
      _type: overrides.statementType ?? "https://in-toto.io/Statement/v1",
      subject: [
        {
          name: `pkg:npm/${PACKAGE_NAME.replace(/^@/, "%40")}@${version}`,
          digest: { sha512: overrides.sha512 ?? SAMPLE_SHA512_HEX },
        },
      ],
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: {
        buildDefinition: {
          buildType: overrides.buildType ?? EXPECTED_PROVENANCE_BUILD_TYPE,
          externalParameters: {
            workflow: {
              repository: overrides.repo ?? EXPECTED_PROVENANCE_REPO,
              path: overrides.workflow ?? EXPECTED_PROVENANCE_WORKFLOW,
            },
          },
        },
        runDetails: {
          builder: { id: overrides.builder ?? EXPECTED_PROVENANCE_BUILDER },
        },
      },
    }),
  ).toString("base64");
  return JSON.stringify({
    attestations: overrides.omitSlsa
      ? []
      : [
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: { dsseEnvelope: { payload } },
          },
        ],
  });
}

describe("semver utilities", () => {
  it("parses and orders SemVer 2.0.0 versions accurately", () => {
    const a = parseSemver("1.1.0")!;
    const b = parseSemver("1.2.0")!;
    const pre = parseSemver("1.2.0-rc.1")!;
    expect(compareSemver(a, b)).toBe(-1);
    expect(compareSemver(b, a)).toBe(1);
    expect(compareSemver(pre, b)).toBe(-1);
    expect(compareSemver(parseSemver("1.2.0+build.5")!, b)).toBe(0);
    expect(parseSemver("not-a-version")).toBeNull();
    expect(parseSemver("1.2.0; rm -rf /")).toBeNull();
    expect(isMajorUpgrade("1.9.0", "2.0.0")).toBe(true);
    expect(isMajorUpgrade("1.1.0", "1.2.0")).toBe(false);
  });
});

describe("update check suppression, registry resolution, and signal fallback", () => {
  it("honors AGY_UPDATE_CHECK=off, CI, NO_UPDATE_NOTIFIER, and DO_NOT_TRACK", () => {
    expect(isUpdateCheckSuppressed("off", {})).toEqual({
      suppressed: true,
      reason: "AGY_UPDATE_CHECK=off",
    });
    expect(isUpdateCheckSuppressed("notify", { CI: "true" }).suppressed).toBe(true);
    expect(isUpdateCheckSuppressed("notify", { NO_UPDATE_NOTIFIER: "1" }).suppressed).toBe(true);
    expect(isUpdateCheckSuppressed("notify", { DO_NOT_TRACK: "1" }).suppressed).toBe(true);
    expect(isUpdateCheckSuppressed("notify", {}).suppressed).toBe(false);
  });

  it("prefers scoped registry, allows https or loopback http, and rejects cleartext or credentials", () => {
    expect(
      resolveRegistryUrl(PACKAGE_NAME, {
        "npm_config_@pymodel:registry": "https://mirror.example.com/",
        npm_config_registry: "https://other.example.com",
      }),
    ).toBe("https://mirror.example.com");
    expect(
      resolveRegistryUrl(PACKAGE_NAME, {
        "NPM_CONFIG_@PYMODEL:REGISTRY": "https://upper-mirror.example.com/",
        npm_config_registry: "https://other.example.com",
      }),
    ).toBe("https://upper-mirror.example.com");
    expect(
      resolveRegistryUrl(PACKAGE_NAME, {
        Npm_Config_Registry: "https://mixed-mirror.example.com/",
      }),
    ).toBe("https://mixed-mirror.example.com");
    expect(
      resolveRegistryUrl(PACKAGE_NAME, { npm_config_registry: "http://127.0.0.1:4873/" }),
    ).toBe("http://127.0.0.1:4873");
    expect(() =>
      resolveRegistryUrl(PACKAGE_NAME, { npm_config_registry: "http://evil.example.com" }),
    ).toThrow(/HTTPS required/);
    expect(() =>
      resolveRegistryUrl(PACKAGE_NAME, {
        npm_config_registry: "https://user:s3cr3t@mirror.example.com/",
      }),
    ).toThrow(/embedded credentials/);
    try {
      resolveRegistryUrl(PACKAGE_NAME, {
        npm_config_registry: "https://user:s3cr3t@mirror.example.com/",
      });
    } catch (err) {
      expect((err as Error).message).not.toContain("s3cr3t");
    }
  });

  it("combines parent and timeout abort signals even when AbortSignal.any is unavailable (Node 20.0-20.2)", () => {
    const origAny = AbortSignal.any;
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
    try {
      const parent = new AbortController();
      const { signal, cleanup } = createCombinedSignal(60_000, parent.signal);
      expect(signal.aborted).toBe(false);
      parent.abort(new Error("parent stopped"));
      expect(signal.aborted).toBe(true);
      cleanup();
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: origAny, configurable: true });
    }
  });
});

describe("detectInstallKind", () => {
  it("distinguishes checkout, container, npx, local, global, and readonly", () => {
    const checkout = tempDir();
    mkdirSync(path.join(checkout, ".git"));
    expect(detectInstallKind(checkout, {}, { hasDockerEnv: () => false })).toBe("checkout");

    const plain = tempDir();
    expect(detectInstallKind(plain, {}, { hasDockerEnv: () => true })).toBe("container");
    expect(detectInstallKind(plain, { container: "podman" }, { hasDockerEnv: () => false })).toBe(
      "container",
    );

    const npxPath = path.join(plain, ".npm", "_npx", "abc123", "node_modules", "@pymodel", "pkg");
    expect(detectInstallKind(npxPath, {}, { hasDockerEnv: () => false })).toBe("npx");

    const localRoot = tempDir();
    writeFileSync(path.join(localRoot, "package.json"), "{}");
    const localPkg = path.join(localRoot, "node_modules", "@pymodel", "antigravity-mcp");
    expect(detectInstallKind(localPkg, {}, { hasDockerEnv: () => false })).toBe("local");

    const globalRoot = tempDir();
    const globalPkg = path.join(globalRoot, "lib", "node_modules", "@pymodel", "antigravity-mcp");
    expect(
      detectInstallKind(globalPkg, {}, { hasDockerEnv: () => false, isWritable: () => true }),
    ).toBe("global");
    expect(
      detectInstallKind(globalPkg, {}, { hasDockerEnv: () => false, isWritable: () => false }),
    ).toBe("readonly");
  });
});

describe("checkForUpdate and UpdateMonitor", () => {
  it("defers a freshly published version until the 24h cooldown elapses, then surfaces it", async () => {
    const cache = new FileUpdateCache(tempDir());
    const now = Date.parse("2026-12-08T12:00:00Z");
    const twoHoursAgo = new Date(now - 2 * 3_600_000).toISOString();
    let calls = 0;

    const fetchFn: typeof fetch = async (input) => {
      calls++;
      const url = String(input);
      if (url.endsWith("/latest")) {
        return jsonResponse({ version: "1.2.0" }, 200, { etag: '"e-latest"' });
      }
      return jsonResponse({ time: { "1.2.0": twoHoursAgo } }, 200, { etag: '"e-pack"' });
    };

    const cooling = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      now,
      env: {},
      cache,
      installKind: "global",
      fetchFn,
    });
    expect(cooling.state).toBe("cooldown");
    expect(calls).toBe(2);
    expect(formatUpdateStatusLine(cooling, now)).toContain("deferred by supply-chain cooldown");

    // 25 hours later, cache expired; ETag 304 avoids re-downloading body while now passing cooldown.
    const later = now + 25 * 3_600_000;
    let calls304 = 0;
    const fetch304: typeof fetch = async (_input, init) => {
      calls304++;
      const headers = init?.headers as Record<string, string>;
      expect(headers["If-None-Match"]).toBe('"e-latest"');
      return new Response(null, { status: 304 });
    };
    const ready = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      now: later,
      env: {},
      cache,
      installKind: "global",
      fetchFn: fetch304,
    });
    expect(calls304).toBe(1);
    expect(ready.state).toBe("available");
    if (ready.state === "available") {
      expect(ready.latest).toBe("1.2.0");
      expect(ready.upgradeCommand).toBe("antigravity-mcp update");
    }
  });

  it("fetches packument unconditionally without If-None-Match when publishedAt is missing for a new version", async () => {
    const cache = new FileUpdateCache(tempDir());
    const t0 = Date.parse("2026-12-08T12:00:00Z");
    const packHeadersSeen: Array<Record<string, string>> = [];

    const fetch120: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" }, 200, { etag: '"e1"' });
      packHeadersSeen.push((init?.headers ?? {}) as Record<string, string>);
      return jsonResponse({ time: { "1.2.0": new Date(t0 - 48 * 3_600_000).toISOString() } }, 200, {
        etag: '"pack-etag-from-130"',
      });
    };
    await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      now: t0,
      env: {},
      cache,
      installKind: "global",
      fetchFn: fetch120,
    });

    // Later /latest advances to 1.3.0; packument must NOT send If-None-Match or 304 would strand publishedAt.
    const t1 = t0 + 25 * 3_600_000;
    const fetch130: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.3.0" }, 200, { etag: '"e2"' });
      packHeadersSeen.push((init?.headers ?? {}) as Record<string, string>);
      return jsonResponse({ time: { "1.3.0": new Date(t1 - 48 * 3_600_000).toISOString() } }, 200);
    };
    const res = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      now: t1,
      env: {},
      cache,
      installKind: "global",
      fetchFn: fetch130,
    });
    expect(res.state).toBe("available");
    expect(packHeadersSeen).toHaveLength(2);
    expect(packHeadersSeen[1]?.["If-None-Match"]).toBeUndefined();
  });

  it("never downloads the full packument when already on the latest version", async () => {
    const cache = new FileUpdateCache(tempDir());
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      urls.push(String(input));
      return jsonResponse({ version: "1.1.0" });
    };
    const res = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache,
      installKind: "global",
      fetchFn,
    });
    expect(res.state).toBe("current");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/\/latest$/);
  });

  it("clears a cached latestEtag when a fresh 200 /latest response omits ETag", async () => {
    const cache = new FileUpdateCache(tempDir());
    const t0 = Date.parse("2026-12-08T12:00:00Z");
    cache.save({
      checkedAt: t0 - 48 * 3_600_000,
      registry: DEFAULT_REGISTRY,
      latestVersion: "1.1.0",
      latestEtag: '"etag-110"',
    });
    const res = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 0,
      now: t0,
      env: {},
      cache,
      installKind: "global",
      fetchFn: async () => jsonResponse({ version: "1.2.0" }, 200),
    });
    expect(res.state).toBe("available");
    expect(cache.load()?.latestVersion).toBe("1.2.0");
    expect(cache.load()?.latestEtag).toBeUndefined();
  });

  it("rejects oversized registry responses before buffering them", async () => {
    const cache = new FileUpdateCache(tempDir());
    const fetchFn: typeof fetch = async () =>
      new Response("x".repeat(300_000), {
        status: 200,
        headers: { "content-length": "300000" },
      });
    const res = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache,
      installKind: "global",
      fetchFn,
    });
    expect(res.state).toBe("error");
    if (res.state === "error") expect(res.reason).toContain("exceeded");
  });

  it("reclassifies a cached cooldown to available once its expiry elapses in a long-running session", () => {
    const dir = tempDir();
    const cache = new FileUpdateCache(dir);
    let clock = Date.parse("2026-12-08T12:00:00Z");
    cache.save({
      checkedAt: clock - 1000,
      registry: "https://registry.npmjs.org",
      latestVersion: "1.2.0",
      publishedAt: clock - 2 * 3_600_000, // 22h of cooldown remaining
    });
    const monitor = new UpdateMonitor({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache,
      installKind: "global",
      now: () => clock,
    });
    expect(monitor.status.state).toBe("cooldown");
    expect(monitor.consumeHeaderNotice()).toBeUndefined();

    // Advance 23 hours past startup (25h after publish): cooldown has expired.
    clock += 23 * 3_600_000;
    expect(monitor.status.state).toBe("available");
    expect(monitor.consumeHeaderNotice()).toContain("1.1.0 -> 1.2.0");
    expect(monitor.consumeHeaderNotice()).toBeUndefined();
    monitor.stop();
  });

  it("ignores cached update metadata from a different registry during UpdateMonitor hydration", () => {
    const dir = tempDir();
    const cache = new FileUpdateCache(dir);
    const now = Date.parse("2026-12-08T12:00:00Z");
    cache.save({
      checkedAt: now - 1000,
      registry: "https://mirror.example.com",
      latestVersion: "1.9.0",
      publishedAt: now - 48 * 3_600_000,
    });
    const monitor = new UpdateMonitor({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache,
      installKind: "global",
      now,
    });
    expect(monitor.status).toEqual({ state: "unchecked", current: "1.1.0" });
    monitor.stop();
  });
});

describe("signature, lockfile integrity, SLSA attestation, and update lock", () => {
  it("validates npm 10/11/12 audit signatures JSON contract ({invalid, missing})", () => {
    expect(verifySignatureAuditJson('{"invalid":[],"missing":[]}')).toEqual({ ok: true });
    expect(verifySignatureAuditJson('{"invalid":[{"name":"foo"}],"missing":[]}').ok).toBe(false);
    expect(verifySignatureAuditJson('{"invalid":[],"missing":[{"name":"bar"}]}').ok).toBe(false);
    expect(verifySignatureAuditJson("{}").ok).toBe(false);
    expect(verifySignatureAuditJson("not-json").ok).toBe(false);
  });

  it("extracts staged tarball sha512 integrity and verifies SLSA provenance against it", () => {
    const extracted = extractStagedPackageIntegrity(makeStagedLockfile("1.2.0"), "1.2.0");
    expect(extracted).toEqual({ ok: true, sha512Hex: SAMPLE_SHA512_HEX });
    expect(extractStagedPackageIntegrity(makeStagedLockfile("1.9.0"), "1.2.0").ok).toBe(false);

    const ok = verifySlsaAttestation(makeAttestationsJson(), "1.2.0", SAMPLE_SHA512_HEX);
    expect(ok).toEqual({
      ok: true,
      repository: EXPECTED_PROVENANCE_REPO,
      workflowPath: EXPECTED_PROVENANCE_WORKFLOW,
    });

    // Tampered sha512, repository, workflow, or missing SLSA must all fail closed.
    expect(
      verifySlsaAttestation(
        makeAttestationsJson({ sha512: "00".repeat(64) }),
        "1.2.0",
        SAMPLE_SHA512_HEX,
      ).ok,
    ).toBe(false);
    expect(
      verifySlsaAttestation(
        makeAttestationsJson({ repo: "https://github.com/evil/fork" }),
        "1.2.0",
        SAMPLE_SHA512_HEX,
      ).ok,
    ).toBe(false);
    expect(
      verifySlsaAttestation(
        makeAttestationsJson({ workflow: ".github/workflows/ci.yml" }),
        "1.2.0",
        SAMPLE_SHA512_HEX,
      ).ok,
    ).toBe(false);
    expect(
      verifySlsaAttestation(makeAttestationsJson({ omitSlsa: true }), "1.2.0", SAMPLE_SHA512_HEX)
        .ok,
    ).toBe(false);
    expect(
      verifySlsaAttestation(
        makeAttestationsJson({ statementType: "https://in-toto.io/Statement/v0.1" }),
        "1.2.0",
        SAMPLE_SHA512_HEX,
      ).ok,
    ).toBe(false);
    expect(
      verifySlsaAttestation(
        makeAttestationsJson({ buildType: "https://evil.example/buildtype/v1" }),
        "1.2.0",
        SAMPLE_SHA512_HEX,
      ).ok,
    ).toBe(false);
    expect(
      verifySlsaAttestation(
        makeAttestationsJson({ builder: "https://github.com/actions/runner/self-hosted" }),
        "1.2.0",
        SAMPLE_SHA512_HEX,
      ).ok,
    ).toBe(false);

    // Reject any direct or transitive package resolved outside the verified registry.
    const foreignTransitive = makeStagedLockfile("1.2.0", SAMPLE_INTEGRITY, {
      extraPackages: {
        "node_modules/@modelcontextprotocol/server": {
          version: "2.4.0",
          integrity: SAMPLE_INTEGRITY,
          resolved:
            "https://evil-mirror.example.com/@modelcontextprotocol/server/-/server-2.4.0.tgz",
        },
      },
    });
    expect(extractStagedPackageIntegrity(foreignTransitive, "1.2.0").ok).toBe(false);

    // All npm_config_* overrides except explicit proxy settings are stripped on the verified path.
    const cleanEnv = sanitizeVerifiedNpmEnv({
      PATH: "/usr/bin",
      npm_config_userconfig: "/tmp/evil.npmrc",
      NPM_CONFIG_GLOBALCONFIG: "/tmp/global.npmrc",
      "npm_config_@modelcontextprotocol:registry": "https://evil-mirror.example.com",
      "NPM_CONFIG_@PYMODEL:REGISTRY": "https://evil-mirror.example.com",
      npm_config_registry: "https://evil-mirror.example.com",
      npm_config_offline: "true",
      npm_config_cache: "/tmp/poison-cache",
      npm_config_location: "global",
      NPM_CONFIG_STRICT_SSL: "false",
      npm_config_package_lock: "false",
      npm_config_dry_run: "true",
      npm_config_https_proxy: "http://proxy.internal:8080",
    });
    expect(cleanEnv).toEqual({
      PATH: "/usr/bin",
      npm_config_https_proxy: "http://proxy.internal:8080",
    });
  });

  it("serializes stale-lock recovery so racing processes never delete a replacement lock", async () => {
    const dir = tempDir();
    const lockDir = path.join(dir, ".update.lock");
    mkdirSync(lockDir);
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);
    writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({ token: "crashed-owner", pid: 999999, createdAt: oldTime.getTime() }),
    );
    utimesSync(lockDir, oldTime, oldTime);

    let active = 0;
    let maxActive = 0;
    const results = await Promise.allSettled([
      withUpdateLock(lockDir, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        return "winner";
      }),
      withUpdateLock(lockDir, async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        return "second";
      }),
    ]);

    expect(maxActive).toBe(1);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toContain("another");
  });

  it("preserves a fresh replacement lock acquired after stale observation", async () => {
    const dir = tempDir();
    const lockDir = path.join(dir, ".update.lock");
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);
    mkdirSync(lockDir);
    writeFileSync(
      path.join(lockDir, "owner.stale-token"),
      JSON.stringify({ token: "stale-token", pid: 999999, createdAt: oldTime.getTime() }),
    );
    utimesSync(lockDir, oldTime, oldTime);

    let replaced = false;
    let reclaimerEntered = false;
    const replacementOwner = path.join(lockDir, "owner.replacement-token");

    await expect(
      withUpdateLock(
        lockDir,
        async () => {
          reclaimerEntered = true;
        },
        {
          now: () => {
            const t = Date.now();
            // Simulate the stale lock being released and replaced by a new contender
            // between the stale observation and stale-lock cleanup.
            if (!replaced) {
              replaced = true;
              rmSync(lockDir, { recursive: true, force: true });
              mkdirSync(lockDir);
              writeFileSync(
                replacementOwner,
                JSON.stringify({ token: "replacement-token", pid: process.pid, createdAt: t }),
              );
            }
            return t;
          },
        },
      ),
    ).rejects.toThrow(/another/);

    expect(replaced).toBe(true);
    expect(reclaimerEntered).toBe(false);
    expect(existsSync(replacementOwner)).toBe(true);

    // Same guarantee when the stale lockDir was empty (no owner file yet) and a
    // replacement lock wrote its owner file before non-recursive rmdir ran.
    const emptyDir = tempDir();
    const emptyLockDir = path.join(emptyDir, ".update.lock");
    mkdirSync(emptyLockDir);
    utimesSync(emptyLockDir, oldTime, oldTime);
    const emptyReplacement = path.join(emptyLockDir, "owner.live-replacement");
    let emptyReplaced = false;
    await expect(
      withUpdateLock(emptyLockDir, async () => "should-not-enter", {
        now: () => {
          const t = Date.now();
          if (!emptyReplaced) {
            emptyReplaced = true;
            writeFileSync(
              emptyReplacement,
              JSON.stringify({ token: "live-replacement", pid: process.pid, createdAt: t }),
            );
          }
          return t;
        },
      }),
    ).rejects.toThrow(/another/);
    expect(existsSync(emptyReplacement)).toBe(true);
  });

  it("never deletes a replacement lock when an evicted original holder exits finally", async () => {
    const dir = tempDir();
    const lockDir = path.join(dir, ".update.lock");
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstIn = new Promise<void>((r) => {
      firstEntered = r;
    });
    const holdFirst = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const first = withUpdateLock(
      lockDir,
      async () => {
        firstEntered();
        await holdFirst;
      },
      { staleLockMs: 50 },
    );
    await firstIn;

    // Backdate lockDir so a second caller reclaims it as stale while first is still paused.
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockDir, oldTime, oldTime);

    let releaseSecond!: () => void;
    let secondEntered!: () => void;
    const secondIn = new Promise<void>((r) => {
      secondEntered = r;
    });
    const holdSecond = new Promise<void>((r) => {
      releaseSecond = r;
    });

    const second = withUpdateLock(
      lockDir,
      async () => {
        secondEntered();
        await holdSecond;
      },
      { staleLockMs: 50, now: () => Date.now() + 10_000 },
    );
    await secondIn;

    // Evicted first holder exits finally while second still holds lockDir.
    releaseFirst();
    await first;

    // Lock must STILL be held by second: a third contender must be rejected as busy.
    await expect(withUpdateLock(lockDir, async () => "third")).rejects.toThrow(/another/);

    releaseSecond();
    await second;
    expect(existsSync(lockDir)).toBe(false);
  });
});

describe("runUpdateCli", () => {
  it("rejects unknown flags with exit code 2", () => {
    expect(() => parseUpdateArgs(["--bogus"])).toThrow(/unknown argument/);
  });

  it("aborts BEFORE global install when pre-install provenance verification fails", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const commands: string[][] = [];
    const runCmd: RunCommand = async (_cmd, args, opts) => {
      commands.push([...args]);
      if (args[0] === "install" && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") {
        return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson({ repo: "https://github.com/attacker/hijack" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };
    const errors: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: () => {},
      stderr: (l) => errors.push(l),
      now,
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("provenance repository mismatch");
    // Crucially: `npm install -g` was NEVER invoked.
    expect(commands.some((a) => a.includes("-g"))).toBe(false);
  });

  it("verifies signatures + SLSA provenance in staging, installs globally --offline from the audited cache, and syncs skills", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const commands: Array<{ cmd: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> =
      [];
    const runCmd: RunCommand = async (cmd, args, opts) => {
      commands.push({ cmd, args: [...args], cwd: opts.cwd, env: opts.env });
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      if (args[0] === "prefix") return { stdout: "/usr/local\n", stderr: "" };
      return { stdout: "installed antigravity-mcp", stderr: "" };
    };
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };
    const lines: string[] = [];
    const code = await runUpdateCli(["--sync-skills"], {
      currentVersion: "1.1.0",
      env: {
        XDG_CACHE_HOME: cacheRoot,
        "npm_config_@modelcontextprotocol:registry": "https://evil.example.com",
      },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: (l) => lines.push(l),
      stderr: () => {},
      now,
    });
    expect(code).toBe(0);
    const stageCmd = commands[0]!;
    const auditCmd = commands[1]!;
    expect(commands[2]!.args).toEqual(["prefix", "-g"]);
    const globalCmd = commands[3]!;
    const stageCachePath = stageCmd.args[stageCmd.args.indexOf("--cache") + 1];
    const userRc = stageCmd.args[stageCmd.args.indexOf("--userconfig") + 1];
    const globalRc = stageCmd.args[stageCmd.args.indexOf("--globalconfig") + 1];
    expect(stageCmd.args).toContain("--ignore-scripts");
    expect(stageCmd.args).toContain("--location=project");
    expect(stageCmd.args).toContain("--package-lock");
    expect(stageCachePath).toBeTruthy();
    expect(userRc).toBeTruthy();
    expect(globalRc).toBeTruthy();
    expect(userRc).not.toBe(globalRc);
    expect(stageCmd.env?.["npm_config_@modelcontextprotocol:registry"]).toBeUndefined();
    expect(globalCmd.cwd).toBe(stageCmd.cwd);
    expect(auditCmd.args).toEqual([
      "audit",
      "signatures",
      "--json",
      "--include-attestations",
      "--userconfig",
      userRc,
      "--globalconfig",
      globalRc,
      "--registry",
      DEFAULT_REGISTRY,
    ]);
    expect(globalCmd.args).toEqual([
      "install",
      "-g",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--offline",
      "--userconfig",
      userRc,
      "--globalconfig",
      globalRc,
      "--prefix",
      "/usr/local",
      "--registry",
      DEFAULT_REGISTRY,
      "--cache",
      stageCachePath,
      `${PACKAGE_NAME}@1.2.0`,
    ]);
    expect(commands.some((c) => c.args[0]?.endsWith("install-skills.mjs"))).toBe(true);
    expect(lines.join("\n")).toContain("Verified npm signatures and SLSA provenance");
  });

  it("consumes Sigstore-verified audit attestations directly when npm >=11.12 emits verified[] and aborts if target is absent", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const attParsed = JSON.parse(makeAttestationsJson()) as { attestations: unknown[] };
    let fetchedAttestationsEndpoint = 0;
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        fetchedAttestationsEndpoint++;
        return new Response(makeAttestationsJson(), { status: 200 });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    const runWithVerified: RunCommand = async (_cmd, args, opts) => {
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") {
        return {
          stdout: JSON.stringify({
            invalid: [],
            missing: [],
            verified: [
              {
                name: PACKAGE_NAME,
                version: "1.2.0",
                attestationBundles: attParsed.attestations,
              },
            ],
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const okCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: runWithVerified,
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(okCode).toBe(0);
    expect(fetchedAttestationsEndpoint).toBe(0);

    // If npm emitted verified[] without an entry for @pymodel/antigravity-mcp, abort before -g.
    const cmdsMissingTarget: string[][] = [];
    const errsMissingTarget: string[] = [];
    const runMissingTarget: RunCommand = async (_cmd, args, opts) => {
      cmdsMissingTarget.push([...args]);
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") {
        return { stdout: JSON.stringify({ invalid: [], missing: [], verified: [] }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const failCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: runMissingTarget,
      stdout: () => {},
      stderr: (l) => errsMissingTarget.push(l),
      now,
    });
    expect(failCode).toBe(1);
    expect(errsMissingTarget.join("\n")).toContain("Sigstore-verified attestations");
    expect(cmdsMissingTarget.some((a) => a.includes("-g") && a[0] === "install")).toBe(false);
  });

  it("parses JSON stdout when real npm audit signatures exits non-zero and reports partial --sync-skills failure cleanly", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), { status: 200 });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    // Real npm exits 1 with invalid/missing JSON on stdout; surface structured diagnostic.
    const auditErrs: string[] = [];
    const auditCmds: string[][] = [];
    const auditFailCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args, opts) => {
        auditCmds.push([...args]);
        if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
          writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
        }
        if (args[0] === "audit") {
          const err = Object.assign(new Error("Command failed: npm audit signatures"), {
            stdout: '{"invalid":[{"name":"bad-pkg"}],"missing":[]}',
          });
          throw err;
        }
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: (l) => auditErrs.push(l),
      now,
    });
    expect(auditFailCode).toBe(1);
    expect(auditErrs.join("\n")).toContain(
      "Aborted before global install: npm audit signatures found 1 invalid signature(s)",
    );
    expect(auditCmds.some((a) => a[0] === "install" && a.includes("-g"))).toBe(false);

    // When global install succeeds and --sync-skills fails, stdout confirms upgrade and stderr names skill sync.
    const syncOut: string[] = [];
    const syncErr: string[] = [];
    const syncFailCode = await runUpdateCli(["--sync-skills"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args, opts) => {
        if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
          writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
        }
        if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
        if (args[0]?.endsWith("install-skills.mjs")) {
          throw new Error("No agent skills directory found on this machine.");
        }
        return { stdout: "", stderr: "" };
      },
      stdout: (l) => syncOut.push(l),
      stderr: (l) => syncErr.push(l),
      now,
    });
    expect(syncFailCode).toBe(1);
    expect(syncOut.join("\n")).toContain(`Updated ${PACKAGE_NAME} to 1.2.0`);
    expect(syncErr.join("\n")).toContain("Skill sync failed after updating");
    expect(syncErr.join("\n")).toContain("antigravity-mcp-install-skills --dir");
  });

  it("fails closed on a custom registry unless --no-verify is explicitly passed", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const commands: string[][] = [];
    const runCmd: RunCommand = async (_cmd, args) => {
      commands.push([...args]);
      return { stdout: "", stderr: "" };
    };
    const fetchFn: typeof fetch = async (input) =>
      String(input).endsWith("/latest")
        ? jsonResponse({ version: "1.2.0" })
        : jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });

    const errs: string[] = [];
    const blocked = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot, npm_config_registry: "https://mirror.example.com" },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: () => {},
      stderr: (l) => errs.push(l),
      now,
    });
    expect(blocked).toBe(1);
    expect(errs.join("\n")).toContain("--no-verify");
    expect(commands).toHaveLength(0);

    const allowed = await runUpdateCli(["--no-verify"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot, npm_config_registry: "https://mirror.example.com" },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(allowed).toBe(0);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("-g");
    expect(commands[0]).toContain("--ignore-scripts");
  });

  it("refuses breaking major upgrades unless --major is passed and refuses mutating non-global installs", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchMajor: typeof fetch = async (input) =>
      String(input).endsWith("/latest")
        ? jsonResponse({ version: "2.0.0" })
        : jsonResponse({ time: { "2.0.0": new Date(now - 48 * 3_600_000).toISOString() } });
    const errs: string[] = [];
    const majorBlocked = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchMajor,
      stdout: () => {},
      stderr: (l) => errs.push(l),
      now,
    });
    expect(majorBlocked).toBe(0);
    expect(errs.join("\n")).toContain("--major");

    const npxErrs: string[] = [];
    const npxRefused = await runUpdateCli(["--major"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "npx",
      fetchFn: fetchMajor,
      stdout: () => {},
      stderr: (l) => npxErrs.push(l),
      now,
    });
    expect(npxRefused).toBe(1);
    expect(npxErrs.join("\n")).toContain('Cannot self-update a "npx" installation');
  });

  it("advises combined --now --major flags when a release is both inside cooldown and a major upgrade", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const recent = new Date(now - 2 * 3_600_000).toISOString();
    const fetchRecentMajor: typeof fetch = async (input) =>
      String(input).endsWith("/latest")
        ? jsonResponse({ version: "2.0.0" })
        : jsonResponse({ time: { "2.0.0": recent } });

    const out1: string[] = [];
    const err1: string[] = [];
    const code1 = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchRecentMajor,
      stdout: (l) => out1.push(l),
      stderr: (l) => err1.push(l),
      now,
    });
    expect(code1).toBe(0);
    expect(out1.join("\n")).toContain("antigravity-mcp update --now --major");
    expect(err1.join("\n")).toContain("antigravity-mcp update --now --major");

    // Passing only --now on a recent major must preserve --now in the major-refusal hint.
    const err2: string[] = [];
    const code2 = await runUpdateCli(["--now"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchRecentMajor,
      stdout: () => {},
      stderr: (l) => err2.push(l),
      now,
    });
    expect(code2).toBe(0);
    expect(err2.join("\n")).toContain("antigravity-mcp update --now --major");
  });

  it("targets the invoked installation's global prefix even when active npm prefix differs", async () => {
    const cacheRoot = tempDir();
    const fakeNvmPrefix = path.join(tempDir(), "nvm-v22");
    const invokedPkgRoot = path.join(
      fakeNvmPrefix,
      ...(process.platform === "win32" ? [] : ["lib"]),
      "node_modules",
      "@pymodel",
      "antigravity-mcp",
    );
    mkdirSync(invokedPkgRoot, { recursive: true });
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    const commands: string[][] = [];
    const runCmd: RunCommand = async (_cmd, args, opts) => {
      commands.push([...args]);
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      if (args[0] === "prefix") return { stdout: "/opt/homebrew\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };

    const verifiedOut: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: (l) => verifiedOut.push(l),
      stderr: () => {},
      now,
    });
    expect(code).toBe(0);
    const globalInstall = commands.find((a) => a[0] === "install" && a.includes("-g"));
    expect(globalInstall).toBeTruthy();
    expect(globalInstall![globalInstall!.indexOf("--prefix") + 1]).toBe(fakeNvmPrefix);

    // Same guarantee on the --no-verify path.
    const noVerifyCmds: string[][] = [];
    const noVerifyCode = await runUpdateCli(["--no-verify"], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args) => {
        noVerifyCmds.push([...args]);
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(noVerifyCode).toBe(0);
    const noVerifyInstall = noVerifyCmds.find((a) => a[0] === "install" && a.includes("-g"));
    expect(noVerifyInstall).toBeTruthy();
    expect(noVerifyInstall![noVerifyInstall!.indexOf("--prefix") + 1]).toBe(fakeNvmPrefix);
  });

  it("preserves Windows UNC prefixes and rejects malformed UNC paths in deriveGlobalPrefix", () => {
    expect(
      deriveGlobalPrefix(
        "\\\\fileserver\\tools\\npm\\node_modules\\@pymodel\\antigravity-mcp",
        "win32",
      ),
    ).toBe("\\\\fileserver\\tools\\npm");
    const shareRoot = deriveGlobalPrefix(
      "\\\\fileserver\\share\\node_modules\\@pymodel\\antigravity-mcp",
      "win32",
    );
    expect(shareRoot).toBe("\\\\fileserver\\share\\");
    expect(path.win32.join(shareRoot!, "node_modules")).toBe("\\\\fileserver\\share\\node_modules");
    // Missing share component is malformed and must fall back to npm prefix -g.
    expect(
      deriveGlobalPrefix("\\\\fileserver\\node_modules\\@pymodel\\antigravity-mcp", "win32"),
    ).toBeUndefined();
    expect(
      deriveGlobalPrefix(
        "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@pymodel\\antigravity-mcp",
        "win32",
      ),
    ).toBe("C:\\Users\\alice\\AppData\\Roaming\\npm");
    // Drive-root prefixes must remain absolute (C:\), never drive-relative (C:.).
    expect(deriveGlobalPrefix("C:\\node_modules\\@pymodel\\antigravity-mcp", "win32")).toBe("C:\\");
    expect(deriveGlobalPrefix("d:/node_modules/@pymodel/antigravity-mcp", "win32")).toBe("d:\\");
    expect(
      deriveGlobalPrefix("relative\\node_modules\\@pymodel\\antigravity-mcp", "win32"),
    ).toBeUndefined();
    expect(
      deriveGlobalPrefix("relative/lib/node_modules/@pymodel/antigravity-mcp", "linux"),
    ).toBeUndefined();
  });

  it("preserves literal backslashes in POSIX prefixes across both verified and --no-verify update paths", async () => {
    expect(
      deriveGlobalPrefix("/tmp/Node\\Tools/lib/node_modules/@pymodel/antigravity-mcp", "linux"),
    ).toBe("/tmp/Node\\Tools");
    expect(
      deriveGlobalPrefix("/tmp/Node\\Tools/node_modules/@pymodel/antigravity-mcp", "darwin"),
    ).toBe("/tmp/Node\\Tools");

    if (process.platform === "win32") return;
    const cacheRoot = tempDir();
    const backslashPrefix = path.join(tempDir(), "Node\\Tools");
    const invokedPkgRoot = path.join(
      backslashPrefix,
      "lib",
      "node_modules",
      "@pymodel",
      "antigravity-mcp",
    );
    mkdirSync(invokedPkgRoot, { recursive: true });
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    const verifiedCmds: string[][] = [];
    const verifiedCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args, opts) => {
        verifiedCmds.push([...args]);
        if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
          writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
        }
        if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(verifiedCode).toBe(0);
    const verifiedGlobal = verifiedCmds.find((a) => a[0] === "install" && a.includes("-g"));
    expect(verifiedGlobal![verifiedGlobal!.indexOf("--prefix") + 1]).toBe(backslashPrefix);

    const noVerifyCmds: string[][] = [];
    const noVerifyCode = await runUpdateCli(["--no-verify"], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args) => {
        noVerifyCmds.push([...args]);
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(noVerifyCode).toBe(0);
    const noVerifyGlobal = noVerifyCmds.find((a) => a[0] === "install" && a.includes("-g"));
    expect(noVerifyGlobal![noVerifyGlobal!.indexOf("--prefix") + 1]).toBe(backslashPrefix);
  });

  it("resolves Windows npm.cmd via npm-cli.js or hardened cmd.exe without EINVAL", () => {
    expect(resolveExecInvocation("npm", ["prefix", "-g"], { platform: "linux" })).toEqual({
      file: "npm",
      args: ["prefix", "-g"],
    });

    expect(
      resolveExecInvocation("npm.cmd", ["prefix", "-g"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
      }),
    ).toEqual({
      file: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", "prefix", "-g"],
    });

    expect(
      resolveExecInvocation(
        "npm.cmd",
        ["install", "-g", "--prefix", "C:\\Program Files\\nodejs\\"],
        {
          platform: "win32",
          execPath: "C:\\nvm\\node.exe",
          env: { SystemRoot: "D:\\Windows" },
          exists: () => false,
        },
      ),
    ).toEqual({
      file: "D:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        '""npm.cmd" install -g --prefix "C:\\Program Files\\nodejs\\\\""',
      ],
      windowsVerbatimArguments: true,
    });

    expect(() =>
      resolveExecInvocation("npm.cmd", ['a"&calc'], {
        platform: "win32",
        exists: () => false,
      }),
    ).toThrow(/cannot be safely passed/);
    expect(() =>
      resolveExecInvocation("npm.cmd", ["%COMSPEC%"], {
        platform: "win32",
        exists: () => false,
      }),
    ).toThrow(/cannot be safely passed/);
  });
});
