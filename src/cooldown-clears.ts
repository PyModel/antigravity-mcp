import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CooldownClearOptions, CooldownSource } from "./quota.js";

export const modelHash = (model: string) => createHash("sha256").update(model).digest("hex");

interface Marker {
  name: string;
  id: string;
  parent?: string;
  hash: string;
  estimatesOnly: boolean;
  min: number;
}

// The marker's identity orders a clear relative to an observation, even when
// two processes see the same clock tick. No model names or account data.
function parse(name: string): Marker | undefined {
  const match = /^([a-f0-9]{64})-([ae])-([\d.e+-]+)-([a-f0-9]{32})(?:_([a-f0-9]{32}))?$/.exec(name);
  if (!match || !Number.isFinite(Number(match[3]))) return;
  return {
    name,
    id: match[4]!,
    parent: match[5],
    hash: match[1]!,
    estimatesOnly: match[2] === "e",
    min: Number(match[3]),
  };
}

/** The original observation's matching clear IDs, or undefined if a newer clear intervened. */
export type CooldownGuard = (
  model: string,
  until: number,
  source: CooldownSource,
) => string[] | undefined;

export class ClearSnapshot {
  private readonly byModel = new Map<string, Marker[]>();

  constructor(names: Set<string>) {
    for (const name of names) {
      const marker = parse(name);
      if (!marker) continue;
      const group = this.byModel.get(marker.hash);
      if (group) group.push(marker);
      else this.byModel.set(marker.hash, [marker]);
    }
  }

  matching(hash: string, until: number, source: CooldownSource): string[] {
    const ids: string[] = [];
    for (const marker of this.byModel.get(hash) ?? []) {
      if (until > marker.min && (!marker.estimatesOnly || source === "estimate"))
        ids.push(marker.id);
    }
    return ids.sort();
  }
}

/** A snapshot predating a matching clear cannot publish or restore a cooldown. */
export class CooldownClears {
  private readonly local = new Set<string>();

  constructor(private readonly dir?: string) {}

  private markers(): Set<string> {
    if (this.dir) {
      try {
        return new Set([...this.local, ...readdirSync(this.dir)]);
      } catch {
        // Missing or unavailable cache. Local clears still apply.
      }
    }
    return new Set(this.local);
  }

  snapshot(): ClearSnapshot {
    return new ClearSnapshot(this.markers());
  }

  observe(): CooldownGuard {
    const seen = this.snapshot();
    return (model, until, source) => {
      const hash = modelHash(model);
      const ids = seen.matching(hash, until, source);
      const current = this.snapshot().matching(hash, until, source);
      return current.every((id) => ids.includes(id)) ? ids : undefined;
    };
  }

  clear(models: readonly string[], opts: CooldownClearOptions = {}, now = 0): void {
    const min = Math.max(0, opts.minUntilMs ?? 0);
    if (!Number.isFinite(min)) return;
    const prior = this.markers();
    for (const hash of new Set(models.map(modelHash))) {
      const estimatesOnly = opts.keepModelBackoffs === true;
      const previous: Marker[] = [];
      let parent: Marker | undefined;
      for (const file of prior) {
        if (!file.startsWith(hash)) continue;
        const old = parse(file);
        if (!old || old.hash !== hash) continue;
        previous.push(old);
        if (
          old.estimatesOnly === estimatesOnly &&
          old.min < min &&
          (!parent || parent.min < old.min)
        )
          parent = old;
      }
      const scope = estimatesOnly ? "e" : "a";
      const id = randomUUID().replaceAll("-", "");
      const name = `${hash}-${scope}-${min}-${id}${parent ? "_" + parent.id : ""}`;
      let persisted = false;
      if (this.dir) {
        try {
          mkdirSync(this.dir, { recursive: true, mode: 0o700 });
          writeFileSync(join(this.dir, name), "", { mode: 0o600, flag: "wx" });
          persisted = true;
        } catch {
          // A failed marker cannot supersede any other process's evidence.
        }
      }
      if (!persisted) this.local.add(name);

      // A later clear with a lower threshold supersedes the earlier one.
      // Once thresholds pass, any live record is above both. Compact only
      // along an observed parent link: concurrent clears can finish in either order.
      const superseded = new Set<string>();
      for (const old of previous) {
        if (old.parent && old.min <= now && (!this.dir || !this.local.has(old.name)))
          superseded.add(old.parent);
      }
      for (const old of previous) {
        if ((old.min >= min && (!estimatesOnly || old.estimatesOnly)) || superseded.has(old.id))
          this.remove(old, persisted);
      }
    }
  }

  private remove(marker: Marker, persisted: boolean) {
    this.local.delete(marker.name);
    if (persisted && this.dir) {
      try {
        rmSync(join(this.dir, marker.name), { force: true });
      } catch {
        // Redundant markers are harmless.
      }
    }
  }
}
