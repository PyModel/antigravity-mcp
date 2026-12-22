import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Opt-in write-confinement capability profiles for language build caches and local sockets (`AG-15`/`AG-16`). */
export const WRITE_PROFILES = [
  "go",
  "node",
  "rust",
  "python",
  "caches",
  "docker",
  "sockets",
] as const;
export type WriteProfile = (typeof WRITE_PROFILES)[number];

const WRITE_PROFILE_SET: ReadonlySet<string> = new Set(WRITE_PROFILES);

export interface SandboxCarveOuts {
  dirs: string[];
  files: string[];
}

export function isWriteProfile(value: string): value is WriteProfile {
  return WRITE_PROFILE_SET.has(value);
}

function safeRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function safeStat(target: string) {
  try {
    return statSync(target);
  } catch {
    return undefined;
  }
}

function safeLstat(target: string) {
  try {
    return lstatSync(target);
  } catch {
    return undefined;
  }
}

function isRegularNonSymlinkFile(target: string): boolean {
  const lst = safeLstat(target);
  return Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
}

function isRealNonSymlinkDir(target: string): boolean {
  const lst = safeLstat(target);
  return Boolean(lst && !lst.isSymbolicLink() && lst.isDirectory());
}

/**
 * Verifies every existing component along `commonDir/<relParts>` is symlink-free
 * and matches the expected file/directory kind, failing closed on any symlink escape.
 */
function safeCommonSubpath(
  commonDir: string,
  relParts: readonly string[],
  expectDir: boolean,
): string | undefined {
  let cur = commonDir;
  for (let i = 0; i < relParts.length; i++) {
    cur = path.join(cur, relParts[i]!);
    const lst = safeLstat(cur);
    if (!lst) return path.join(commonDir, ...relParts);
    if (lst.isSymbolicLink()) return undefined;
    const isLeaf = i === relParts.length - 1;
    if (!isLeaf && !lst.isDirectory()) return undefined;
    if (isLeaf && (expectDir ? !lst.isDirectory() : !lst.isFile())) return undefined;
  }
  return cur;
}

/** Rejects filesystem root and the bare home directory so an env var can never unconfine the host. */
function safeCarveDir(
  raw: string | undefined,
  home: string,
  baseDir = process.cwd(),
): string | undefined {
  if (!raw?.trim()) return undefined;
  const resolved = path.resolve(baseDir, raw.trim());
  if (path.dirname(resolved) === resolved) return undefined;
  if (resolved === home || resolved === safeRealpath(home)) return undefined;
  return resolved;
}

/**
 * Resolves Seatbelt write carve-outs for linked `git worktree` roots (`AG-15`).
 *
 * Inside a linked worktree, `.git` is a regular file pointing to the main repo's
 * `.git/worktrees/<name>`, whose `commondir` points to the shared `.git`.
 * Carving out only `<worktreeGitDir>` plus `<commonDir>/{objects,refs,logs/refs}`
 * and `<commonDir>/packed-refs{,.lock}` lets `git add` and `git commit` succeed
 * under `write_scope: "workspace"` / `"paths"` without exposing `hooks/`, `config`,
 * sibling worktrees, or the main working tree.
 */
function readTrimmedFile(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8").slice(0, 4096).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Verifies a `.git` file points to a real linked-worktree admin dir with a matching back-pointer. */
function resolveVerifiedWorktreeGitDir(dotGit: string, home: string): string | undefined {
  const canonDotGit = safeRealpath(dotGit);
  const content = readTrimmedFile(dotGit);
  const match = content ? /^gitdir:\s*(.+)$/m.exec(content) : null;
  if (!canonDotGit || !match?.[1]) return undefined;
  const gitDir = safeRealpath(path.resolve(path.dirname(dotGit), match[1].trim()));
  const safeGitDir = gitDir ? safeCarveDir(gitDir, home) : undefined;
  if (!safeGitDir || !isRealNonSymlinkDir(safeGitDir)) return undefined;
  if (!isRegularNonSymlinkFile(path.join(safeGitDir, "HEAD"))) return undefined;
  const backPtrFile = path.join(safeGitDir, "gitdir");
  if (!isRegularNonSymlinkFile(backPtrFile)) return undefined;
  const backPtr = readTrimmedFile(backPtrFile);
  if (!backPtr || safeRealpath(path.resolve(safeGitDir, backPtr)) !== canonDotGit) {
    return undefined;
  }
  return safeGitDir;
}

/** Resolves verified `<commonDir>/{objects,refs,logs/refs,packed-refs*}` carve-outs for `gitDir`. */
function collectCommonDirCarveOuts(
  gitDir: string,
  home: string,
  dirs: Set<string>,
  files: Set<string>,
): void {
  const commonFile = path.join(gitDir, "commondir");
  if (!isRegularNonSymlinkFile(commonFile)) return;
  const relCommon = readTrimmedFile(commonFile);
  if (!relCommon) return;
  const resolvedCommon = safeRealpath(path.resolve(gitDir, relCommon));
  const commonDir = resolvedCommon ? safeCarveDir(resolvedCommon, home) : undefined;
  // Real git worktree admin dirs always sit at `<commonDir>/worktrees/<name>`.
  if (
    !commonDir ||
    commonDir === gitDir ||
    path.dirname(gitDir) !== path.join(commonDir, "worktrees") ||
    !isRealNonSymlinkDir(commonDir) ||
    !isRegularNonSymlinkFile(path.join(commonDir, "HEAD")) ||
    !isRealNonSymlinkDir(path.join(commonDir, "objects")) ||
    !isRealNonSymlinkDir(path.join(commonDir, "refs"))
  ) {
    return;
  }
  for (const parts of [["objects"], ["refs"], ["logs", "refs"]] as const) {
    const target = safeCommonSubpath(commonDir, parts, true);
    if (target) dirs.add(target);
  }
  for (const name of ["packed-refs", "packed-refs.lock"] as const) {
    const target = safeCommonSubpath(commonDir, [name], false);
    if (target) files.add(target);
  }
}

export function resolveLinkedWorktreeCarveOuts(
  roots: readonly string[],
  home: string = homedir(),
): SandboxCarveOuts {
  const dirs = new Set<string>();
  const files = new Set<string>();
  const seenGitFiles = new Set<string>();

  for (const root of roots) {
    let cur = safeRealpath(root) ?? path.resolve(root);
    const stRoot = safeStat(cur);
    if (stRoot && !stRoot.isDirectory()) cur = path.dirname(cur);

    for (;;) {
      const dotGit = path.join(cur, ".git");
      const lst = safeLstat(dotGit);
      if (lst) {
        if (!lst.isSymbolicLink() && lst.isFile() && !seenGitFiles.has(dotGit)) {
          seenGitFiles.add(dotGit);
          const gitDir = resolveVerifiedWorktreeGitDir(dotGit, home);
          if (gitDir) {
            dirs.add(gitDir);
            collectCommonDirCarveOuts(gitDir, home, dirs, files);
          }
        }
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  return { dirs: [...dirs], files: [...files] };
}

/**
 * Resolves opt-in Seatbelt directory and file carve-outs for language build caches and Docker sockets.
 * `runDir` is where agy runs with `env`: a relative cache path in it starts there.
 */
export function resolveWriteProfileCarveOuts(
  profiles: readonly WriteProfile[],
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  runDir?: string,
): SandboxCarveOuts {
  const expanded = new Set<WriteProfile>();
  for (const p of profiles) {
    if (p === "caches") {
      expanded.add("go");
      expanded.add("node");
      expanded.add("rust");
      expanded.add("python");
    } else if (p === "sockets") {
      expanded.add("docker");
      expanded.add("sockets");
    } else {
      expanded.add(p);
    }
  }

  const dirs = new Set<string>();
  const files = new Set<string>();
  const addDir = (p: string | undefined) => {
    const safe = safeCarveDir(p, home, runDir);
    if (safe) dirs.add(safe);
  };

  if (expanded.has("go")) {
    addDir(env.GOCACHE);
    addDir(env.GOMODCACHE);
    const gopath = safeCarveDir(env.GOPATH, home, runDir);
    if (gopath) addDir(path.join(gopath, "pkg"));
    addDir(path.join(home, "Library", "Caches", "go-build"));
    addDir(path.join(home, ".cache", "go-build"));
    addDir(path.join(home, "go", "pkg"));
  }

  if (expanded.has("node")) {
    addDir(env.npm_config_cache);
    addDir(env.NPM_CONFIG_CACHE);
    addDir(env.PNPM_HOME);
    addDir(env.YARN_CACHE_FOLDER);
    addDir(path.join(home, ".npm"));
    addDir(path.join(home, ".cache", "node"));
    addDir(path.join(home, "Library", "Caches", "pnpm"));
    addDir(path.join(home, ".pnpm-store"));
    addDir(path.join(home, "Library", "Caches", "Yarn"));
    addDir(path.join(home, ".bun", "install", "cache"));
  }

  if (expanded.has("rust")) {
    const cargoHome = safeCarveDir(env.CARGO_HOME, home, runDir) ?? path.join(home, ".cargo");
    addDir(path.join(cargoHome, "registry"));
    addDir(path.join(cargoHome, "git"));
    files.add(path.join(cargoHome, ".package-cache"));
    files.add(path.join(cargoHome, ".package-cache-lock"));
  }

  if (expanded.has("python")) {
    addDir(env.UV_CACHE_DIR);
    addDir(env.PIP_CACHE_DIR);
    addDir(path.join(home, "Library", "Caches", "pip"));
    addDir(path.join(home, "Library", "Caches", "uv"));
    addDir(path.join(home, ".cache", "pip"));
    addDir(path.join(home, ".cache", "uv"));
  }

  if (expanded.has("docker")) {
    files.add("/var/run/docker.sock");
    files.add("/private/var/run/docker.sock");
    addDir(path.join(home, ".docker"));
    addDir(path.join(home, ".colima"));
    addDir(path.join(home, ".orbstack", "run"));
    const dockerHost = env.DOCKER_HOST?.trim();
    if (dockerHost?.startsWith("unix://")) {
      const sock = dockerHost.slice("unix://".length).trim();
      if (sock && path.isAbsolute(sock) && path.dirname(sock) !== sock) {
        files.add(sock);
        if (existsSync(sock)) {
          const real = safeRealpath(sock);
          if (real) files.add(real);
        }
      }
    }
  }

  if (expanded.has("sockets")) {
    addDir("/var/run/postgresql");
    addDir("/private/var/run/postgresql");
    if (env.PGHOST?.trim().startsWith("/")) addDir(env.PGHOST);
    addDir(env.XDG_RUNTIME_DIR);
    addDir(path.join(home, "Library", "Application Support", "Postgres"));
  }

  return { dirs: [...dirs], files: [...files] };
}
