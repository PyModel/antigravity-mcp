import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_REGISTRY,
  FileUpdateCache,
  PACKAGE_NAME,
  UpdateMonitor,
  checkForUpdate,
  fetchRegistryResponse,
} from "../src/update.js";
import {
  extractStagedPackageIntegrity,
  runUpdateCli,
  verifySignatureAuditJson,
  verifySlsaAttestation,
  type RunCommand,
} from "../src/cli-update.js";

const temps: string[] = [];
function tempDir(prefix = "agy-swarm-c-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("C14: fetchRegistryResponse validates every redirect hop manually", () => {
  it("uses redirect:manual and blocks insecure HTTP redirect hops without following them", async () => {
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const cancelSpy = vi.fn(async () => {});
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), redirect: init?.redirect });
      const res = new Response("redirecting", {
        status: 302,
        headers: { location: "http://evil.example/hijack" },
      });
      Object.defineProperty(res, "body", {
        value: { cancel: cancelSpy },
        configurable: true,
      });
      return res;
    };

    await expect(
      fetchRegistryResponse(
        fetchFn,
        `${DEFAULT_REGISTRY}/${encodeURIComponent(PACKAGE_NAME)}/latest`,
        {
          timeoutMs: 2000,
          userAgent: "test/1.0.0",
        },
      ),
    ).rejects.toThrow(/HTTPS required/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("follows valid HTTPS relative redirects and caps hop loops", async () => {
    let hop = 0;
    const validFetch: typeof fetch = async (input, init) => {
      expect(init?.redirect).toBe("manual");
      hop++;
      if (hop === 1) {
        return new Response(null, { status: 302, headers: { location: "/v2/latest" } });
      }
      expect(String(input)).toBe("https://registry.npmjs.org/v2/latest");
      return new Response('{"version":"1.2.0"}', { status: 200 });
    };
    const res = await fetchRegistryResponse(validFetch, "https://registry.npmjs.org/pkg/latest", {
      timeoutMs: 2000,
      userAgent: "test/1.0.0",
    });
    expect(res.status).toBe(200);
    expect(hop).toBe(2);

    const loopFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { location: "https://registry.npmjs.org/loop" } });
    await expect(
      fetchRegistryResponse(loopFetch, "https://registry.npmjs.org/loop", {
        timeoutMs: 2000,
        userAgent: "test/1.0.0",
      }),
    ).rejects.toThrow(/redirect limit/i);
  });
});

describe("C15: UpdateMonitor.stop() preserves cached status and non-OK bodies are cancelled", () => {
  it("does not overwrite cached status with error when stop() aborts an in-flight fetch", async () => {
    const cache = new FileUpdateCache(tempDir());
    const now = Date.parse("2026-12-08T12:00:00Z");
    // Expired cache (>24h old) so start() initiates a network refresh, while constructor hydrates "available".
    cache.save({
      checkedAt: now - 48 * 3_600_000,
      registry: DEFAULT_REGISTRY,
      latestVersion: "1.2.0",
      publishedAt: now - 48 * 3_600_000,
    });
    let fetchStarted!: () => void;
    const started = new Promise<void>((r) => {
      fetchStarted = r;
    });
    const fetchFn: typeof fetch = async (_input, init) => {
      fetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    };
    const monitor = new UpdateMonitor({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache,
      installKind: "global",
      fetchFn,
      now,
    });
    expect(monitor.status.state).toBe("available");
    monitor.start();
    await started;
    monitor.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(monitor.status.state).toBe("available");
  });

  it("cancels non-OK response bodies in checkForUpdate and cli-update", async () => {
    const latestCancel = vi.fn(async () => {});
    const fetchLatestErr: typeof fetch = async () => {
      const res = new Response("error", { status: 503 });
      Object.defineProperty(res, "body", { value: { cancel: latestCancel }, configurable: true });
      return res;
    };
    const r1 = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache: new FileUpdateCache(tempDir()),
      installKind: "global",
      fetchFn: fetchLatestErr,
    });
    expect(r1.state).toBe("error");
    expect(latestCancel).toHaveBeenCalledTimes(1);

    const packCancel = vi.fn(async () => {});
    const fetchPackErr: typeof fetch = async (input) => {
      if (String(input).endsWith("/latest")) {
        return new Response(JSON.stringify({ version: "1.2.0" }), { status: 200 });
      }
      const res = new Response("error", { status: 502 });
      Object.defineProperty(res, "body", { value: { cancel: packCancel }, configurable: true });
      return res;
    };
    const r2 = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache: new FileUpdateCache(tempDir()),
      installKind: "global",
      fetchFn: fetchPackErr,
    });
    expect(r2.state).toBe("error");
    expect(packCancel).toHaveBeenCalledTimes(1);

    const attCancel = vi.fn(async () => {});
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const sampleBuf = createHash("sha512").update("tarball").digest();
    const lockfile = JSON.stringify({
      packages: {
        "": {},
        [`node_modules/${PACKAGE_NAME}`]: {
          version: "1.2.0",
          integrity: `sha512-${sampleBuf.toString("base64")}`,
          resolved: `${DEFAULT_REGISTRY}/${PACKAGE_NAME}/-/pkg-1.2.0.tgz`,
        },
      },
    });
    const runCmd: RunCommand = async (_cmd, args, opts) => {
      if (args[0] === "install" && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), lockfile);
      }
      if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const fetchAttErr: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return new Response('{"version":"1.2.0"}', { status: 200 });
      if (url.includes("/-/npm/v1/attestations/")) {
        const res = new Response("err", { status: 500 });
        Object.defineProperty(res, "body", { value: { cancel: attCancel }, configurable: true });
        return res;
      }
      return new Response(
        JSON.stringify({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } }),
        { status: 200 },
      );
    };
    const exitCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchAttErr,
      runCmd,
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(exitCode).toBe(1);
    expect(attCancel).toHaveBeenCalledTimes(1);
  });
});

describe("C16: cli-update rejects JSON arrays and malformed attestations without TypeError", () => {
  const sha = "aa".repeat(64);

  it("rejects top-level JSON arrays in parseJsonObj callers", () => {
    const sig = verifySignatureAuditJson("[]");
    expect(sig.ok).toBe(false);
    if (!sig.ok) expect(sig.reason).toContain("did not return a JSON object");

    const lock = extractStagedPackageIntegrity("[]", "1.2.0");
    expect(lock.ok).toBe(false);
    if (!lock.ok) expect(lock.reason).toContain("did not return a JSON object");

    const slsa = verifySlsaAttestation("[]", "1.2.0", sha);
    expect(slsa.ok).toBe(false);
    if (!slsa.ok) expect(slsa.reason).toContain("did not return a JSON object");
  });

  it("returns ok:false instead of throwing TypeError on malformed lockfile or attestation shapes", () => {
    expect(extractStagedPackageIntegrity('{"packages":[]}', "1.2.0").ok).toBe(false);
    expect(
      extractStagedPackageIntegrity('{"packages":{"node_modules/foo":null}}', "1.2.0").ok,
    ).toBe(false);

    expect(verifySlsaAttestation('{"attestations":"bad"}', "1.2.0", sha).ok).toBe(false);
    expect(verifySlsaAttestation('{"attestations":[null]}', "1.2.0", sha).ok).toBe(false);
    expect(
      verifySlsaAttestation(
        JSON.stringify({
          attestations: [
            {
              predicateType: "https://slsa.dev/provenance/v1",
              bundle: { dsseEnvelope: { payload: 12345 } },
            },
          ],
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);

    const wrapPayload = (payloadObj: unknown) =>
      JSON.stringify({
        attestations: [
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: {
              dsseEnvelope: {
                payload: Buffer.from(JSON.stringify(payloadObj)).toString("base64"),
              },
            },
          },
        ],
      });

    expect(
      verifySlsaAttestation(
        wrapPayload({
          _type: "https://in-toto.io/Statement/v1",
          predicateType: "https://slsa.dev/provenance/v1",
          subject: "not-an-array",
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);

    expect(
      verifySlsaAttestation(
        wrapPayload({
          _type: "https://in-toto.io/Statement/v1",
          predicateType: "https://slsa.dev/provenance/v1",
          subject: [null],
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);

    expect(
      verifySlsaAttestation(
        wrapPayload({
          _type: "https://in-toto.io/Statement/v1",
          predicateType: "https://slsa.dev/provenance/v1",
          subject: [
            {
              name: `pkg:npm/${PACKAGE_NAME}@1.2.0`,
              digest: { sha512: 999 },
            },
          ],
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);
  });
});
