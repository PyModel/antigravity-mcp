import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPreRunBackup, finalizeBackup } from "../src/write-backup.js";
import {
  captureFileManifest,
  diffFileManifests,
  findWriteScopeViolations,
} from "../src/write-tracker.js";
import { snapshotTree, treeChanged } from "../src/worktree.js";
import { envInt } from "./property-env.js";

const RUNS = envInt("INV_RUNS", 25);
const LIMIT = 60_000;
const SEED = envInt("INV_SEED", 20261221, Number.MIN_SAFE_INTEGER);

/**
 * Write tracking against an independent model of the tree: after any sequence of
 * file operations the report names exactly the paths that differ, and the backup
 * holds the bytes that were there before.
 */

const PATHS = [
  "a.txt",
  "src/b.ts",
  "src/deep/c d.txt",
  "..foo/x",
  "-dash",
  "é.txt",
  "src/node_modules/z.js",
  "ign/gen.txt",
  "src/out.o",
];
const GITIGNORE = "ign/\n*.o\n";
const isIgnored = (rel: string) => rel.startsWith("ign/") || rel.endsWith(".o");

type Op =
  | { kind: "write"; path: string; text: string }
  | { kind: "sameSize"; path: string }
  | { kind: "delete"; path: string }
  | { kind: "exec"; path: string }
  | { kind: "rename"; path: string; to: string }
  | { kind: "link"; path: string; target: string };

const anyPath = fc.constantFrom(...PATHS);
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("write" as const), path: anyPath, text: fc.string() }),
  fc.record({ kind: fc.constant("sameSize" as const), path: anyPath }),
  fc.record({ kind: fc.constant("delete" as const), path: anyPath }),
  fc.record({ kind: fc.constant("exec" as const), path: anyPath }),
  fc.record({ kind: fc.constant("rename" as const), path: anyPath, to: anyPath }),
  fc.record({
    kind: fc.constant("link" as const),
    path: anyPath,
    target: fc.constantFrom("a.txt", "/nowhere", "../elsewhere-long"),
  }),
);
const seedFiles = fc.uniqueArray(fc.record({ path: anyPath, text: fc.string() }), {
  selector: (f) => f.path,
  maxLength: PATHS.length,
});

/** Operations before the first scan, so the tree starts with links and executable files too. */
const setup = fc.array(op, { maxLength: 5 });

/** A link that only changes its target: random operations seldom hit one path twice. */
const RETARGET: [Op, Op] = [
  { kind: "link", path: PATHS[0]!, target: "a.txt" },
  { kind: "link", path: PATHS[0]!, target: "/nowhere" },
];
/** The same link made again: the tracker may list it, the test must not depend on it. */
const REMAKE: Op[] = [{ kind: "delete", path: PATHS[0]! }, RETARGET[0]];

const temps: string[] = [];
function temp(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-inv-fs-")));
  temps.push(dir);
  return dir;
}
// The model knows only the fixture's .gitignore, so a personal ignore rule must not apply.
beforeAll(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterAll(() => {
  vi.unstubAllEnvs();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function put(root: string, rel: string, text: string): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  rmSync(full, { force: true });
  writeFileSync(full, text, { mode: 0o644 });
}

function seed(root: string, files: { path: string; text: string }[], git: boolean): void {
  if (git) {
    execFileSync("git", ["-c", "maintenance.auto=false", "init", "-q", root]);
    writeFileSync(path.join(root, ".gitignore"), GITIGNORE);
  }
  for (const f of files) put(root, f.path, f.text);
}

const kindOf = (full: string) => {
  try {
    const st = lstatSync(full);
    return st.isSymbolicLink() ? "link" : st.isFile() ? "file" : "other";
  } catch {
    return "none";
  }
};

function apply(root: string, o: Op): void {
  const full = path.join(root, o.path);
  const kind = kindOf(full);
  if (o.kind === "write") put(root, o.path, o.text);
  else if (o.kind === "sameSize" && kind === "file") {
    const buf = readFileSync(full);
    if (buf.length) buf[0] = buf[0]! ^ 1;
    writeFileSync(full, buf);
  } else if (o.kind === "delete") rmSync(full, { force: true });
  else if (o.kind === "exec" && kind === "file") chmodSync(full, 0o755);
  else if (o.kind === "rename" && kind !== "none" && o.path !== o.to) {
    mkdirSync(path.dirname(path.join(root, o.to)), { recursive: true });
    renameSync(full, path.join(root, o.to));
  } else if (o.kind === "link") {
    mkdirSync(path.dirname(full), { recursive: true });
    if (kind === "link" && readlinkSync(full) === o.target) return;
    rmSync(full, { force: true });
    symlinkSync(o.target, full);
  }
}

/** The model: every file or link below root, read without the code under test. */
function truth(root: string): Map<string, { body: string; mode: number }> {
  const out = new Map<string, { body: string; mode: number }>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.name === ".git") continue;
      if (e.isDirectory()) walk(full);
      else {
        const st = lstatSync(full);
        const body = e.isSymbolicLink()
          ? `link:${readlinkSync(full)}`
          : `file:${readFileSync(full).toString("base64")}`;
        out.set(path.relative(root, full), { body, mode: e.isSymbolicLink() ? 0 : st.mode });
      }
    }
  };
  walk(root);
  return out;
}

function expectedChanges(
  before: ReturnType<typeof truth>,
  after: ReturnType<typeof truth>,
): string[] {
  const out: string[] = [];
  for (const rel of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(rel);
    const a = after.get(rel);
    if (!b) out.push(`added ${rel}`);
    else if (!a) out.push(`deleted ${rel}`);
    else if (a.body !== b.body) out.push(`modified ${rel}`);
    else if (a.mode !== b.mode) out.push(`mode_changed ${rel}`);
  }
  return out.sort();
}

describe("file tracking invariants", () => {
  it.each([true, false])(
    "reports exactly the paths that differ, and keeps their old bytes (git: %s)",
    { timeout: LIMIT },
    async (git) => {
      await fc.assert(
        fc.asyncProperty(
          seedFiles,
          setup,
          fc.array(op, { maxLength: 8 }),
          async (files, early, ops) => {
            const root = temp();
            const env = { XDG_CACHE_HOME: temp() };
            seed(root, files, git);
            for (const o of early) apply(root, o);
            const model = truth(root);
            const before = await captureFileManifest([root]);
            const backup = await createPreRunBackup("run_inv", before, env);
            for (const o of ops) apply(root, o);
            const after = await captureFileManifest([root], { previous: before });
            const summary = await diffFileManifests(before, after, { cwd: root });

            const got = summary.changedFiles.map((c) => `${c.status} ${c.path}`).sort();
            const now = truth(root);
            const want = expectedChanges(model, now);
            // The tracker compares a link's timestamp, so a link made again with the same target
            // may be listed. Nothing else may be.
            const isRemadeLink = (rel: string) =>
              !!now.get(rel)?.body.startsWith("link:") &&
              now.get(rel)!.body === model.get(rel)?.body;
            const real = got.filter((g) => !isRemadeLink(g.slice("modified ".length)));
            expect(real).toEqual(want);
            expect(summary.totalChanged).toBe(got.length);
            expect(summary.reason).toBeUndefined();
            if (git) {
              for (const c of summary.changedFiles) {
                expect([c.path, c.gitignored ?? false]).toEqual([c.path, isIgnored(c.path)]);
              }
            }

            const dir = await finalizeBackup(backup, summary);
            if (!got.length) {
              expect(dir).toBeUndefined();
              expect(existsSync(backup!.dir)).toBe(false);
              return;
            }
            const saved = JSON.parse(readFileSync(path.join(dir!, "manifest.json"), "utf8")) as {
              backups: Record<string, string>;
            };
            const lost = want
              .map((w) => w.slice(w.indexOf(" ") + 1))
              .filter((rel) => model.get(rel)?.body.startsWith("file:"));
            expect(Object.keys(saved.backups).sort()).toEqual(lost.sort());
            for (const rel of lost) {
              const bytes = readFileSync(saved.backups[rel]!).toString("base64");
              expect(`file:${bytes}`).toBe(model.get(rel)!.body);
            }
          },
        ),
        {
          seed: SEED,
          numRuns: RUNS,
          examples: [
            [[], [RETARGET[0]], [RETARGET[1]]],
            [[], [RETARGET[0]], REMAKE],
          ],
        },
      );
    },
  );

  it.each([true, false])(
    "the read-only watcher sees every net change, and none in an untouched tree (git: %s)",
    { timeout: LIMIT },
    async (git) => {
      await fc.assert(
        fc.asyncProperty(
          seedFiles,
          setup,
          fc.array(op, { maxLength: 4 }),
          async (files, early, ops) => {
            const root = temp();
            seed(root, files, git);
            for (const o of early) apply(root, o);
            const model = truth(root);
            const before = await snapshotTree(root);
            expect(treeChanged(before, await snapshotTree(root))).toBe(false);
            for (const o of ops) apply(root, o);
            // Nothing is committed here, and the watcher covers content, not mode, of untracked files.
            const want = expectedChanges(model, truth(root)).filter(
              (w) => !w.startsWith("mode_changed"),
            );
            // A rewrite with the same bytes may or may not be flagged; a real change must be.
            if (want.length) {
              expect([want, treeChanged(before, await snapshotTree(root))]).toEqual([want, true]);
            }
          },
        ),
        { seed: SEED, numRuns: RUNS },
      );
    },
  );

  it("a changed path is in scope only when it equals or sits below an allowed path", () => {
    const seg = fc.constantFrom("a", "ab", "a b", "..a", "é", "A1");
    const rel = fc.array(seg, { minLength: 1, maxLength: 4 });
    const root = temp();
    fc.assert(
      fc.property(rel, fc.array(rel, { minLength: 1, maxLength: 3 }), (changed, allowed) => {
        const inside = allowed.some((a) => a.every((s, i) => changed[i] === s));
        const file = path.join(root, ...changed);
        expect(
          findWriteScopeViolations(
            [file],
            allowed.map((a) => path.join(...a)),
            root,
          ),
        ).toEqual(inside ? [] : [file]);
      }),
      { seed: SEED, numRuns: RUNS * 20 },
    );
  });
});
