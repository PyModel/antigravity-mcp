import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import type { CooldownClearOptions, CooldownSource } from "./quota.js";

export const modelHash = (model: string) => createHash("sha256").update(model).digest("hex");

/** A missing cache starts empty. A failed scan cannot prove there are no clears. */
export function cooldownFiles(dir: string): string[] | undefined {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return readdirSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(dir)) return [];
    }
  }
}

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

/** Only verified IDs permit publication. An unavailable scan can be retried. */
export type CooldownGuard = (
  model: string,
  until: number,
  source: CooldownSource,
) => string[] | "local" | "unavailable" | undefined;

export class ClearSnapshot {
  private readonly byModel = new Map<string, Marker[]>();

  constructor(
    names: Set<string>,
    readonly verified: boolean,
  ) {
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

  private markers(): { names: Set<string>; verified: boolean } {
    const names = new Set(this.local);
    const files = this.dir ? cooldownFiles(this.dir) : [];
    for (const name of files ?? []) if (name[64] === "-") names.add(name);
    return { names, verified: files !== undefined };
  }

  snapshot(): ClearSnapshot {
    const { names, verified } = this.markers();
    return new ClearSnapshot(names, verified);
  }

  observe(): CooldownGuard {
    const seen = this.snapshot();
    return (model, until, source) => {
      const hash = modelHash(model);
      const ids = seen.matching(hash, until, source);
      const current = this.snapshot();
      if (current.matching(hash, until, source).some((id) => !ids.includes(id))) return;
      if (!current.verified) return seen.verified ? "unavailable" : "local";
      // An observation made without a verified baseline cannot be replayed.
      if (seen.verified) return ids;
    };
  }

  private publish(name: string): boolean {
    if (!this.dir) return false;
    const marker = join(this.dir, name);
    let descriptor: number;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      descriptor = openSync(marker, "wx", 0o600);
    } catch {
      // The name is the entire marker. An empty directory with that exact
      // name also works when the system cannot open a file descriptor.
      try {
        mkdirSync(marker, { recursive: true, mode: 0o700 });
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EEXIST" && existsSync(marker);
      }
    }
    try {
      closeSync(descriptor);
    } catch {
      // Creation committed the clear. Retrying it could undo a peer's newer write.
    }
    return true;
  }

  clear(models: readonly string[], opts: CooldownClearOptions = {}, now = 0): void {
    const min = Math.max(0, opts.minUntilMs ?? 0);
    if (!Number.isFinite(min)) return;
    const { names: prior } = this.markers();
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
      const persisted = this.publish(name);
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
        // A fallback marker is an empty directory. Never remove its contents.
        try {
          rmdirSync(join(this.dir, marker.name));
        } catch {
          // Redundant markers are harmless.
        }
      }
    }
  }
}
