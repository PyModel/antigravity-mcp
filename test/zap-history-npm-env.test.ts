// G4 P13 (c00b8e8): resolveRegistryUrl is invariant under the letter case of npm_config_* env
//        keys (npm itself reads them case-insensitively). Oracle: the lowercase-key env.
// G4 P14 (07d1692): sanitizeVerifiedNpmEnv drops every npm_config_* key (any case) except the
//        three proxy keys, and keeps every non-npm key untouched. Oracle: spec set filter.
// Run P13 at c608f33 (pre-fix) and P14 at 0969144 (pre-fix); both at dcb4915.
import { describe, expect, it } from "vitest";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

type Rng = ReturnType<typeof makeRng>;
const recase = (rng: Rng, s: string) =>
  [...s].map((c) => (rng.bool() ? c.toUpperCase() : c.toLowerCase())).join("");
const which = process.env.G4_PROP ?? "both";

describe(`G4 npm env properties (seed 0x${G4_SEED.toString(16)})`, () => {
  it.runIf(which !== "P14")(
    "P13: registry env key case never changes the resolved registry",
    async () => {
      const { resolveRegistryUrl } = await import("../src/update.js");
      const rng = makeRng(G4_SEED + 13);
      for (let t = 0; t < 200; t++) {
        const lower: Record<string, string> = {};
        if (rng.bool())
          lower["npm_config_registry"] = rng.pick([
            "https://mirror.example.com/",
            "https://r.corp.net/npm/",
          ]);
        if (rng.bool())
          lower["npm_config_@pymodel:registry"] = rng.pick([
            "https://scoped.example.com/",
            "https://s2.example.org/x/",
          ]);
        lower["PATH"] = "/usr/bin";
        const want = resolveRegistryUrl("@pymodel/antigravity-mcp", lower);
        const cased: Record<string, string> = {};
        for (const [k, v] of Object.entries(lower))
          cased[k.startsWith("npm_") ? recase(rng, k) : k] = v;
        expect(
          resolveRegistryUrl("@pymodel/antigravity-mcp", cased),
          `trial ${t}: ${JSON.stringify(Object.keys(cased))}`,
        ).toBe(want);
      }
    },
  );

  it.runIf(which !== "P13")(
    "P14: verified-path npm env keeps only proxy npm_config_* keys",
    async () => {
      const { sanitizeVerifiedNpmEnv } = await import("../src/cli-update.js");
      const rng = makeRng(G4_SEED + 14);
      const NPM = [
        "registry",
        "userconfig",
        "globalconfig",
        "prefix",
        "location",
        "package_lock",
        "global",
        "cache",
        "strict_ssl",
        "ignore_scripts",
        "@evil:registry",
        "proxy",
        "https_proxy",
        "noproxy",
        "audit",
      ];
      const PROXY = new Set(["npm_config_proxy", "npm_config_https_proxy", "npm_config_noproxy"]);
      for (let t = 0; t < 200; t++) {
        const env: Record<string, string> = { PATH: "/usr/bin", HOME: "/h" };
        for (let i = rng.int(1, 6); i > 0; i--)
          env[recase(rng, `npm_config_${rng.pick(NPM)}`)] = `v${i}`;
        const out = sanitizeVerifiedNpmEnv(env);
        for (const [k, v] of Object.entries(env)) {
          const lk = k.toLowerCase();
          const keep = !lk.startsWith("npm_config_") || PROXY.has(lk);
          expect(k in out, `trial ${t}: key ${k} kept=${k in out}, want ${keep}`).toBe(keep);
          if (keep) expect(out[k]).toBe(v);
        }
      }
    },
  );
});
