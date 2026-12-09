import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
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

/** Rejects filesystem root and the bare home directory so an env var can never unconfine the host. */
function safeCarveDir(raw: string | undefined, home: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const resolved = path.resolve(raw.trim());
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
export function resolveLinkedWorktreeCarveOuts(roots: readonly string[]): SandboxCarveOuts {
  const dirs = new Set<string>();
  const files = new Set<string>();
  const seenGitFiles = new Set<string>();

  for (const root of roots) {
    let cur = safeRealpath(root) ?? path.resolve(root);
    const stRoot = safeStat(cur);
    if (stRoot && !stRoot.isDirectory()) cur = path.dirname(cur);

    for (;;) {
      const dotGit = path.join(cur, ".git");
      const st = safeStat(dotGit);
      if (st) {
        if (st.isFile() && !seenGitFiles.has(dotGit)) {
          seenGitFiles.add(dotGit);
          let content = "";
          try {
            content = readFileSync(dotGit, "utf8").slice(0, 4096);
          } catch {
            content = "";
          }
          const match = /^gitdir:\s*(.+)$/m.exec(content);
          if (match?.[1]) {
            const rawGitDir = path.resolve(path.dirname(dotGit), match[1].trim());
            const gitDir = safeRealpath(rawGitDir);
            if (gitDir && safeStat(gitDir)?.isDirectory()) {
              dirs.add(gitDir);
              const commonFile = path.join(gitDir, "commondir");
              if (safeStat(commonFile)?.isFile()) {
                try {
                  const relCommon = readFileSync(commonFile, "utf8").trim();
                  if (relCommon) {
                    const commonDir = safeRealpath(path.resolve(gitDir, relCommon));
                    if (commonDir && commonDir !== gitDir && safeStat(commonDir)?.isDirectory()) {
                      dirs.add(path.join(commonDir, "objects"));
                      dirs.add(path.join(commonDir, "refs"));
                      dirs.add(path.join(commonDir, "logs", "refs"));
                      files.add(path.join(commonDir, "packed-refs"));
                      files.add(path.join(commonDir, "packed-refs.lock"));
                    }
                  }
                } catch {
                  // Ignore unreadable commondir.
                }
              }
            }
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

/** Resolves opt-in Seatbelt directory and file carve-outs for language build caches and Docker sockets. */
export function resolveWriteProfileCarveOuts(
  profiles: readonly WriteProfile[],
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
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
    const safe = safeCarveDir(p, home);
    if (safe) dirs.add(safe);
  };

  if (expanded.has("go")) {
    addDir(env.GOCACHE);
    addDir(env.GOMODCACHE);
    const gopath = safeCarveDir(env.GOPATH, home);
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
    const cargoHome = safeCarveDir(env.CARGO_HOME, home) ?? path.join(home, ".cargo");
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
