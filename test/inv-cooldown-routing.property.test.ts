import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { InvalidRequestError } from "../src/failure.js";
import { ModelRegistry, ModelSkewError } from "../src/models.js";
import {
  ADVERSARIAL_CHAIN,
  COUNCIL_SLOTS,
  FAST_CHAIN,
  prepareFanoutLegs,
  resolveRoute,
} from "../src/routing.js";
import { testConfig } from "./support.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 150);

const scratch = mkdtempSync(path.join(tmpdir(), "inv-cool-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let dirs = 0;

describe("cooldowns shared by several server processes", () => {
  it("never lose or shorten another process's cooldown", () => {
    const models = ["a-high", "b-high", "c-low"] as const;
    const op = fc.oneof(
      {
        weight: 6,
        arbitrary: fc.record({
          op: fc.constant("save" as const),
          who: fc.nat(2),
          model: fc.constantFrom(...models),
          forMs: fc.integer({ min: 1, max: 500 }),
        }),
      },
      { weight: 3, arbitrary: fc.record({ op: fc.constant("wait" as const), ms: fc.nat(200) }) },
      // A process that restarts keeps nothing in memory.
      { weight: 2, arbitrary: fc.record({ op: fc.constant("restart" as const), who: fc.nat(2) }) },
    );
    fc.assert(
      fc.property(fc.array(op, { minLength: 2, maxLength: 25 }), (steps) => {
        const dir = path.join(scratch, `c${dirs++}`);
        const open = () => new FileCooldownStore(dir);
        const stores = [open(), open(), open()];
        let clock = 1_000_000;
        const want = new Map<string, number>();
        for (const s of steps) {
          if (s.op === "wait") clock += s.ms;
          else if (s.op === "restart") stores[s.who] = open();
          else {
            const until = clock + s.forMs;
            stores[s.who]!.save({ [s.model]: until }, clock);
            want.set(s.model, Math.max(until, want.get(s.model) ?? 0));
          }
          for (const store of stores) {
            const seen = store.load();
            for (const m of models) {
              const expected = want.get(m) ?? 0;
              if (expected > clock) expect(seen[m]).toBe(expected);
              else expect(seen[m] ?? 0).toBeLessThanOrEqual(clock);
            }
          }
        }
        rmSync(dir, { recursive: true, force: true });
      }),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});

describe("routing against any account inventory", () => {
  const tier = fc.constantFrom("Low", "Medium", "High");
  const label = fc.oneof(
    fc
      .tuple(fc.constantFrom("3", "3.1", "3.8"), fc.constantFrom("Flash", "Pro"), tier)
      .map(([v, f, t]) => `Gemini ${v} ${f} (${t})`),
    fc
      .tuple(fc.constantFrom("Neon", "Hydrogen", "Carbon"), tier)
      .map(([f, t]) => `Gemini 4 ${f} (${t})`),
    fc
      .tuple(fc.constantFrom("Opus", "Sonnet"), fc.constantFrom("4.6", "5.5"), tier)
      .map(([f, v, t]) => `Claude ${f} ${v} (${t})`),
  );
  const idOf = (name: string) => name.toLowerCase().replace(/[()]/g, "").replace(/\s+/g, "-");
  const inventory = fc.uniqueArray(label, { minLength: 1, maxLength: 12 });
  const registry = (names: string[]) =>
    new ModelRegistry(async () => names.map((n) => `${idOf(n)}\t${n}`).join("\n"));

  it("an explicit model is the only candidate; automatic routes list each model once", async () => {
    await fc.assert(
      fc.asyncProperty(inventory, fc.nat(), async (names, n) => {
        const models = registry(names);
        const wanted = idOf(names[n % names.length]!);
        const explicit = await resolveRoute(
          { model: wanted, chain: FAST_CHAIN },
          null,
          testConfig,
          models,
        );
        expect(explicit.candidates.map((c) => c.model)).toEqual([wanted]);

        const auto = await resolveRoute(
          { toolName: "delegate", chain: FAST_CHAIN },
          null,
          testConfig,
          models,
        ).catch((err: unknown) => {
          // Nothing on the chain is offered: refused before any dispatch.
          expect(err).toBeInstanceOf(ModelSkewError);
          return undefined;
        });
        const ids = auto?.candidates.map((c) => c.model) ?? [];
        expect(new Set(ids).size).toBe(ids.length);
        for (const id of ids) if (id) expect(names.map(idOf)).toContain(id);

        // A saved choice leads and is never dropped without an error.
        const saved = await resolveRoute(
          { toolName: "delegate", chain: FAST_CHAIN },
          { model: wanted, setAt: "" },
          testConfig,
          models,
        );
        expect(saved.candidates[0]?.model).toBe(wanted);
      }),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);

  it("an excluded family never reviews, whatever is saved or listed", async () => {
    await fc.assert(
      fc.asyncProperty(
        inventory,
        fc.constantFrom("gemini", "claude", "gemini-neon", "claude-opus"),
        fc.nat(),
        fc.constantFrom("low" as const, "medium" as const, "high" as const, undefined),
        async (names, excluded, n, effort) => {
          const models = registry(names);
          const saved = idOf(names[n % names.length]!);
          const route = await resolveRoute(
            {
              toolName: "adversarial_review",
              chain: ADVERSARIAL_CHAIN,
              excludeFamilies: [excluded],
              ...(effort ? { effort } : {}),
            },
            { model: saved, setAt: "" },
            testConfig,
            models,
          ).catch((err: unknown) => {
            expect(err).toBeInstanceOf(InvalidRequestError);
            return undefined;
          });
          // An effort can move the lead model onto a sibling the chain also names.
          const ids = (route?.candidates ?? []).map((c) => c.model);
          expect(new Set(ids).size).toBe(ids.length);
          for (const c of route?.candidates ?? []) {
            // "agy chooses" would not be verifiable, so it must not appear either.
            expect(c.model).toBeDefined();
            const row = names.find((x) => idOf(x) === c.model)!;
            const family = row
              .split(" ")
              .filter((w) => /^[A-Z][a-z]+$/.test(w))
              .join("-")
              .toLowerCase();
            expect(family === excluded || family.startsWith(`${excluded}-`)).toBe(false);
          }
        },
      ),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);

  it("a default council never asks one model twice and names what is missing", async () => {
    await fc.assert(
      fc.asyncProperty(inventory, async (names) => {
        const slots = COUNCIL_SLOTS.map((s) => ({
          label: s.label,
          selectors: s.selectors,
          automatic: true,
        }));
        const legs = await prepareFanoutLegs(slots, undefined, registry(names)).catch(
          (err: unknown) => {
            expect(err).toBeInstanceOf(InvalidRequestError);
            return undefined;
          },
        );
        if (!legs) return;
        const asked = legs.flatMap((l) => (l.model ? [l.model] : []));
        expect(asked.length).toBeGreaterThan(0);
        expect(new Set(asked).size).toBe(asked.length);
        expect(legs.length).toBe(COUNCIL_SLOTS.length);
        for (const l of legs) if (!l.model) expect(l.label).toContain("unavailable");
        // Two spellings of one model are one council member, not two votes.
        const twice = [names[0]!, idOf(names[0]!)].map((model) => ({ model, label: model }));
        await expect(prepareFanoutLegs(twice, undefined, registry(names))).rejects.toThrow(
          InvalidRequestError,
        );
      }),
      { seed: 20261221, numRuns: RUNS },
    );
  }, 30_000);
});
