// G4 P5 (bf8fc04 / C14): fetchRegistryResponse never makes the network touch an insecure URL,
// whatever redirect chain the registry answers with. The fake fetch models WHATWG fetch:
// redirect "follow" (the default) chases Location internally and reports only the final url;
// redirect "manual" returns the 3xx. Oracle: an independent https-or-loopback-http predicate
// applied to every URL the fake network actually requested.
import { describe, expect, it } from "vitest";
import { fetchRegistryResponse } from "../src/update.js";
import { makeRng, G4_SEED } from "./zap-history-rng.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
function secure(u: string): boolean {
  const p = new URL(u);
  if (p.username || p.password) return false;
  return p.protocol === "https:" || (p.protocol === "http:" && LOOPBACK.has(p.hostname));
}
const HOPS = [
  "https://registry.npmjs.org/a",
  "https://mirror.example.com/b",
  "http://evil.example.com/c",
  "http://10.0.0.5/d",
  "http://127.0.0.1:4873/e",
  "/relative/f",
];

describe(`G4 P5 registry redirect hops (seed 0x${G4_SEED.toString(16)})`, () => {
  it("never requests an insecure hop and never returns a response that crossed one", async () => {
    const rng = makeRng(G4_SEED + 5);
    for (let trial = 0; trial < 150; trial++) {
      const chain = Array.from({ length: rng.int(0, 4) }, () => rng.pick(HOPS));
      const start = "https://registry.npmjs.org/@pymodel%2fantigravity-mcp/latest";
      // resolve chain into absolute URLs: hop k redirects to chain[k]
      const urls = [start];
      for (const h of chain) urls.push(new URL(h, urls[urls.length - 1]).href);
      const statusFor = (i: number) => rng.pick([301, 302, 303, 307, 308]);
      const statuses = urls.map((_, i) => statusFor(i));
      const requested: string[] = [];
      const respond = (i: number): Response => {
        if (i < urls.length - 1) {
          const r = new Response(null, { status: statuses[i], headers: { location: chain[i]! } });
          Object.defineProperty(r, "url", { value: urls[i] });
          return r;
        }
        const r = new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 });
        Object.defineProperty(r, "url", { value: urls[i] });
        return r;
      };
      let cursor = 0; // the fake server is stateful: hop k is the k-th request
      const fetchFn = (async (input: string | URL, init?: RequestInit) => {
        let i = cursor++;
        if (urls[i] !== String(input))
          throw new Error(`unexpected URL ${String(input)} at hop ${i}`);
        requested.push(urls[i]!);
        if (init?.redirect === "manual") return respond(i);
        while (i < urls.length - 1) {
          i++;
          requested.push(urls[i]!);
        }
        return respond(i);
      }) as typeof fetch;
      let outcome: "ok" | "threw" = "threw";
      try {
        const res = await fetchRegistryResponse(fetchFn, start, {
          timeoutMs: 5_000,
          userAgent: "zap",
        });
        outcome = res.ok ? "ok" : "threw";
      } catch {
        outcome = "threw";
      }
      const bad = requested.filter((u) => !secure(u));
      expect(
        bad,
        `trial ${trial}: chain ${JSON.stringify(urls)} requested insecure ${JSON.stringify(bad)} (outcome ${outcome})`,
      ).toEqual([]);
      if (urls.every(secure) && urls.length <= 6) {
        expect(
          outcome,
          `trial ${trial}: all-secure chain ${JSON.stringify(urls)} should succeed`,
        ).toBe("ok");
      }
    }
  });
});
