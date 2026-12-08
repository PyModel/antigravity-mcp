import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_ENTRIES = 20_000;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_MS = 10_000;
const MAX_SYMLINK_HOPS = 40;

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function git(cwd, args, timeout = 2000) {
  return execFileSync("git", args, {
    cwd,
    timeout,
    killSignal: "SIGKILL",
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Resolves a symlink target even when dangling (ENOENT) by following existing
 * symlink hops and resolving the deepest existing ancestor via realpathSync,
 * then re-appending missing path segments so root-escape checks stay accurate.
 */
function resolveSymlinkTarget(targetPath) {
  let current = resolve(targetPath);
  const tail = [];
  let hops = 0;
  while (true) {
    try {
      const real = realpathSync.native(current);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      try {
        const st = lstatSync(current);
        if (st.isSymbolicLink()) {
          if (++hops > MAX_SYMLINK_HOPS) {
            throw Object.assign(new Error(`too many symlink levels: ${targetPath}`), {
              code: "ELOOP",
            });
          }
          current = resolve(dirname(current), readlinkSync(current));
          continue;
        }
      } catch (statErr) {
        if (statErr?.code !== "ENOENT") throw statErr;
      }
      const parent = dirname(current);
      if (parent === current) return tail.length ? join(current, ...tail.reverse()) : current;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/** Watch the entire repository when cwd is nested, plus every explicit extra root. */
export function workspaceRoots(dirs) {
  const roots = [];
  for (const dir of dirs) {
    const actual = realpathSync.native(dir);
    let root = actual;
    try {
      root = realpathSync.native(git(actual, ["rev-parse", "--show-toplevel"]).toString().trim());
    } catch {
      // A plain directory is still observable, including its ignored/untracked files.
    }
    if (!roots.some((existing) => inside(existing, root))) {
      for (let i = roots.length - 1; i >= 0; i--) if (inside(root, roots[i])) roots.splice(i, 1);
      roots.push(root);
    }
  }
  return roots.sort();
}

/**
 * A bounded content snapshot, never a sandbox. Null means coverage is unknown.
 * Hash all regular files, including ignored files; do not infer equality from
 * unchanged git status, file size, or a collapsed dependency directory.
 */
export function workspaceSnapshot(roots, excludedPaths = []) {
  const started = Date.now();
  const hash = createHash("sha256");
  const exclusions = excludedPaths.map((file) => resolve(file));
  const canonicalRoots = roots.map((root) => {
    try {
      return realpathSync.native(root);
    } catch {
      return resolve(root);
    }
  });
  let entries = 0;
  let bytes = 0;
  const checkBudget = () => {
    if (entries > MAX_ENTRIES || bytes > MAX_BYTES || Date.now() - started > MAX_MS) {
      throw new Error("snapshot limit exceeded (20,000 entries, 128 MiB, or 10 seconds)");
    }
  };
  const add = (value) => hash.update(String(value)).update("\0");
  const snapshotGit = (cwd, args) => {
    checkBudget();
    return git(cwd, args, Math.max(1, Math.min(2000, MAX_MS - (Date.now() - started))));
  };
  const visit = (file) => {
    if (exclusions.some((excluded) => inside(excluded, file))) return;
    entries++;
    checkBudget();
    const stat = lstatSync(file, { bigint: true });
    add(file);
    add(stat.mode);
    if (stat.isSymbolicLink()) {
      add("symlink");
      const target = readlinkSync(file);
      add(target);
      const resolved = resolveSymlinkTarget(resolve(dirname(file), target));
      if (!canonicalRoots.some((root) => inside(root, resolved))) {
        throw new Error(`symlink target is outside the watched roots: ${file}`);
      }
      return;
    }
    if (stat.isDirectory()) {
      add("directory");
      if (existsSync(join(file, ".git"))) {
        // .git administrative data is excluded from traversal. HEAD and the
        // staged index are included explicitly so staging/committing is visible.
        add("git-index");
        hash.update(snapshotGit(file, ["ls-files", "--stage", "-z"]));
        add("git-head");
        try {
          hash.update(snapshotGit(file, ["rev-parse", "--verify", "--quiet", "HEAD"]));
        } catch (error) {
          if (error.status !== 1) throw error;
          add("unborn");
        }
        // Capture the branch identity as well as its commit; detached HEAD is valid.
        try {
          hash.update(snapshotGit(file, ["symbolic-ref", "--quiet", "HEAD"]));
        } catch (error) {
          if (error.status !== 1) throw error;
          add("detached");
        }
      }
      const names = readdirSync(file).sort();
      for (const name of names) {
        if (name !== ".git") visit(join(file, name));
      }
      checkBudget();
      if (readdirSync(file).sort().join("\0") !== names.join("\0")) {
        throw new Error(`directory changed during snapshot: ${file}`);
      }
      return;
    }
    if (!stat.isFile()) throw new Error(`unsupported filesystem entry: ${file}`);
    bytes += Number(stat.size);
    checkBudget();
    add("file");
    add(stat.size);
    add(stat.mtimeNs);
    add(stat.ctimeNs);
    hash.update(readFileSync(file));
    const after = lstatSync(file, { bigint: true });
    if (
      stat.ino !== after.ino ||
      stat.mode !== after.mode ||
      stat.size !== after.size ||
      stat.mtimeNs !== after.mtimeNs ||
      stat.ctimeNs !== after.ctimeNs
    )
      throw new Error(`file changed during snapshot: ${file}`);
  };
  try {
    for (const root of roots) visit(root);
    checkBudget();
    return { digest: hash.digest("hex"), roots, reason: null };
  } catch (error) {
    return { digest: null, roots, reason: error.message };
  }
}

export function parsePorcelainZ(raw) {
  const tokens = raw.split("\0");
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    const x = entry[0];
    const y = entry[1];
    if ((x === "R" || x === "C" || y === "R" || y === "C") && i + 1 < tokens.length) {
      const orig = tokens[++i];
      files.push(`${entry.slice(0, 3)}${orig} -> ${entry.slice(3)}`);
    } else {
      files.push(entry);
    }
  }
  return files;
}

export function touchedFilesByRoot(roots) {
  return roots.map((root) => {
    try {
      const raw = git(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
      ]).toString("utf8");
      return { root, files: parsePorcelainZ(raw) };
    } catch {
      return { root, files: null };
    }
  });
}
