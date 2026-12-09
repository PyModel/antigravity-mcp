import { afterEach, describe, expect, it, vi } from "vitest";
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
  EXPECTED_PROVENANCE_REPO,
  EXPECTED_PROVENANCE_WORKFLOW,
  extractStagedPackageIntegrity,
  sanitizeVerifiedNpmEnv,
  verifySignatureAuditJson,
  verifySlsaAttestation,
  withUpdateLock,
} from "../src/cli-update.js";
import {
  SAMPLE_INTEGRITY,
  SAMPLE_SHA512_HEX,
  jsonResponse,
  makeAttestationsJson,
  makeStagedLockfile,
} from "./update-fixtures.js";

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
