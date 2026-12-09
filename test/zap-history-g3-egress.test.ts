import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as egress from "../src/egress.js";

/**
 * G3 prototype properties for src/egress.ts (seed 0x5a4150c5).
 */
const SEED = 0x5a4150c5;

function makeRng(seed = SEED) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!,
    bool: () => next() < 0.5,
  };
}
type Rng = ReturnType<typeof makeRng>;

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const word = (rng: Rng, n: number, alphabet = ALNUM) =>
  Array.from({ length: n }, () => alphabet[rng.int(0, alphabet.length - 1)]).join("");

/** Secret families added by 3f049c2; `secret` is the part that must not survive. */
function genSecret(rng: Rng): { family: string; text: string; secret: string } {
  switch (rng.int(0, 5)) {
    case 0: {
      const s = `${rng.pick(["sk", "rk", "pk"])}_${rng.pick(["live", "test"])}_${word(rng, rng.int(16, 40))}`;
      return { family: "stripe", text: s, secret: s };
    }
    case 1: {
      const s = `glpat-${word(rng, rng.int(20, 30), ALNUM + "_-")}`;
      return { family: "gitlab", text: s, secret: s };
    }
    case 2: {
      const s = `npm_${word(rng, rng.int(36, 40))}`;
      return { family: "npm", text: s, secret: s };
    }
    case 3: {
      const s = `ASIA${word(rng, 16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}`;
      return { family: "aws-sts", text: s, secret: s };
    }
    default: {
      const pw = `${word(rng, rng.int(8, 20))}`;
      const scheme = rng.pick(["postgres", "mysql", "redis", "mongodb+srv", "amqps"]);
      const text = `${scheme}://${word(rng, 6, "abcdefghij")}:${pw}@db-${rng.int(1, 9)}.internal:5432/app`;
      return { family: "url-credentials", text, secret: pw };
    }
  }
}

const PROSE = [
  "The config loader reads",
  "see commit a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 for context;",
  "export const x = 1;",
  "and then",
  "(connection string)",
  "value:",
];

const text = (r: unknown): string => (typeof r === "string" ? r : (r as { text: string }).text);

describe("G3 redaction", () => {
  it("P-G3-REDACT-FAMILIES (3f049c2): Stripe/GitLab/npm/ASIA keys and URL passwords never survive redact()", () => {
    const rng = makeRng(SEED);
    for (let i = 0; i < 400; i++) {
      const s = genSecret(rng);
      const parts = Array.from({ length: rng.int(0, 4) }, () => rng.pick(PROSE));
      parts.splice(rng.int(0, parts.length), 0, s.text);
      const input = parts.join(rng.pick([" ", "\n", "  "]));
      const out = text(egress.redact(input));
      expect({ family: s.family, input, leaked: out.includes(s.secret) }).toEqual({
        family: s.family,
        input,
        leaked: false,
      });
    }
  });

  it("P-G3-REDACT-DEEP-KEYS (4529ab6): redactDeep scrubs secret-shaped keys and loses no field", () => {
    const rng = makeRng(SEED + 1);
    for (let i = 0; i < 200; i++) {
      const obj: Record<string, unknown> = {};
      const secrets: string[] = [];
      const n = rng.int(1, 6);
      for (let j = 0; j < n; j++) {
        const kind = rng.int(0, 3);
        let key: string;
        if (kind === 0) {
          key = `sk-${word(rng, rng.int(20, 30))}`;
          secrets.push(key);
        } else if (kind === 1) {
          key = rng.pick(["[redacted openai key]", "[redacted openai key] [redacted field 1]"]);
        } else {
          key = `field_${j}_${word(rng, 3)}`;
        }
        obj[key] = `v${j}`;
      }
      const inputKeys = Object.keys(obj).length;
      const out = egress.redactDeep({ nested: obj }).value as { nested: Record<string, unknown> };
      const json = JSON.stringify(out);
      for (const sec of secrets)
        expect({ i, leaked: json.includes(sec) }).toEqual({ i, leaked: false });
      expect({ i, keys: Object.keys(out.nested).length }).toEqual({ i, keys: inputKeys });
      expect(Object.values(out.nested).sort()).toEqual(Object.values(obj).sort());
    }
  });
});

// ---------------------------------------------------------------------------
// Containment: physical (OS) resolution oracle.
// ---------------------------------------------------------------------------
const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function layout() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "g3-egress-")));
  temps.push(base);
  const root = path.join(base, "root");
  mkdirSync(path.join(root, "a", "b"), { recursive: true });
  mkdirSync(path.join(root, "..x", "y"), { recursive: true });
  mkdirSync(path.join(base, "out", "deep", "er"), { recursive: true });
  // root/link -> base/out/deep/er : `root/link/..` is physically base/out/deep.
  symlinkSync(path.join(base, "out", "deep", "er"), path.join(root, "link"));
  // root/inlink -> root/a : `root/inlink/..` is physically root.
  symlinkSync(path.join(root, "a"), path.join(root, "inlink"));
  return { base, root };
}

/** Independent oracle: walk components the way the kernel does. */
function physical(abs: string): string {
  let cur = path.parse(abs).root;
  let missing = false;
  for (const comp of abs.split(path.sep).filter(Boolean)) {
    if (comp === ".") continue;
    if (comp === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, comp);
    if (missing) {
      cur = next;
      continue;
    }
    try {
      cur = lstatSync(next).isSymbolicLink() ? realpathSync(next) : next;
    } catch {
      missing = true;
      cur = next;
    }
  }
  return cur;
}
const inside = (p: string, root: string) => p === root || p.startsWith(root + path.sep);

const COMPONENTS = ["a", "b", "..", "link", "inlink", "..x", "y", ".", "er"];
function genRel(rng: Rng, pool: readonly string[] = COMPONENTS): string {
  const comps = Array.from({ length: rng.int(1, 5) }, () => rng.pick(pool));
  if (rng.int(0, 3) === 0) comps.push("new-file.txt");
  return comps.join(path.sep);
}

function refuses(fn: () => void): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

describe("G3 containment", () => {
  it("P-G3-CONTAIN-PHYSICAL (6cbf208): an absolute path is allowed iff the OS would land inside the root", () => {
    const rng = makeRng(SEED + 2);
    const { root } = layout();
    for (let i = 0; i < 300; i++) {
      const raw = `${root}${path.sep}${genRel(rng)}`; // keep `..` unnormalised
      const want = !inside(physical(raw), root);
      const got = refuses(() => egress.assertWithinRoots([raw], [root]));
      expect({ path: raw, refused: got }).toEqual({ path: raw, refused: want });
    }
  });

  it("P-G3-CONTAIN-SYMLINK-DOTDOT (6cbf208): link/.. is judged where the OS goes (no '..x' names)", () => {
    const rng = makeRng(SEED + 4);
    const { root } = layout();
    const pool = COMPONENTS.filter((c) => c !== "..x");
    for (let i = 0; i < 300; i++) {
      const raw = `${root}${path.sep}${genRel(rng, pool)}`;
      const want = !inside(physical(raw), root);
      const got = refuses(() => egress.assertWithinRoots([raw], [root]));
      expect({ path: raw.slice(root.length), refused: got }).toEqual({
        path: raw.slice(root.length),
        refused: want,
      });
    }
  });

  it("P-G3-CONTAIN-BASEDIR (80044e7): a relative path is judged against the request cwd, not process.cwd()", () => {
    const rng = makeRng(SEED + 3);
    const { root } = layout();
    expect(inside(process.cwd(), root)).toBe(false);
    for (let i = 0; i < 300; i++) {
      const rel = genRel(rng);
      const want = !inside(physical(path.join(root, "a") + path.sep + rel), root);
      const got = refuses(() => egress.assertWithinRoots([rel], [root], path.join(root, "a")));
      expect({ rel, refused: got }).toEqual({ rel, refused: want });
    }
  });
});
