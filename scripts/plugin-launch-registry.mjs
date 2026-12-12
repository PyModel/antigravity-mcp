/**
 * The stale-packument cell of scripts/smoke-plugin-launch.mjs, on a local Verdaccio.
 *
 * It replays the 2.10.0 failure: the npm cache holds the packument of release N, the
 * registry then publishes N+1, and the plugin pinned to N+1 starts with prefer-offline.
 * npm's prefer-offline outranks prefer-online, so a launcher that trusts the cached
 * packument fails with ETARGET; the launcher must revalidate it and serve N+1.
 *
 * Why Verdaccio: the cell needs a real npm registry whose contents change between two
 * npm calls, which the public registry cannot provide. Verdaccio is pinned to an exact
 * version, installed with --ignore-scripts into a temporary prefix by this test only,
 * and is not a dependency of the package. 6.8.0 is the newest release whose engines
 * accept Node 20, the oldest Node this package supports (6.9+ needs Node 22).
 */
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildWorld, judge, startPlugin } from "./plugin-launch-matrix.mjs";

export const VERDACCIO_VERSION = "6.8.0";
const READY_TIMEOUT_MS = 60_000;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Runs npm with its output on stderr; stdout of this script stays a clean report. */
function npm(realNpm, args, env) {
  execFileSync(realNpm, args, { env, stdio: ["ignore", 2, 2], timeout: 300_000 });
}

/** Installs the pinned Verdaccio once per machine into a version-named temp prefix. */
function installVerdaccio(realNpm, baseEnv) {
  const prefix = path.join(tmpdir(), `agy-matrix-verdaccio-${VERDACCIO_VERSION}`);
  const marker = path.join(prefix, "node_modules", "verdaccio", "package.json");
  if (
    existsSync(marker) &&
    JSON.parse(readFileSync(marker, "utf8")).version === VERDACCIO_VERSION
  ) {
    return path.join(prefix, "node_modules", "verdaccio", "bin", "verdaccio");
  }
  mkdirSync(prefix, { recursive: true });
  writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ private: true }));
  npm(
    realNpm,
    [
      "install",
      "--prefix",
      prefix,
      `verdaccio@${VERDACCIO_VERSION}`,
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefer-online",
    ],
    baseEnv,
  );
  return path.join(prefix, "node_modules", "verdaccio", "bin", "verdaccio");
}

function verdaccioConfig(dir, port, pkgName) {
  return [
    `storage: ${JSON.stringify(path.join(dir, "storage"))}`,
    "auth:",
    "  htpasswd:",
    `    file: ${JSON.stringify(path.join(dir, "htpasswd"))}`,
    "    max_users: 10",
    "uplinks:",
    "  npmjs:",
    "    url: https://registry.npmjs.org/",
    "packages:",
    // This package exists only as published here: never merged with the public registry.
    `  ${JSON.stringify(pkgName)}:`,
    "    access: $all",
    "    publish: $authenticated",
    "  '**':",
    "    access: $all",
    "    publish: $authenticated",
    "    proxy: npmjs",
    `listen: 127.0.0.1:${port}`,
    "log: { type: stdout, format: pretty, level: warn }",
    "",
  ].join("\n");
}

/**
 * The env for setting up the registry (install, publish, cache priming): always online,
 * whatever offline settings the invoking shell or .npmrc carries. Only the launcher under
 * test gets the cell's npm settings.
 */
export function onlineNpmEnv(env) {
  const out = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^npm_config_(offline|prefer[-_]offline)$/i.test(key)),
  );
  return {
    ...out,
    npm_config_offline: "false",
    npm_config_prefer_offline: "false",
    npm_config_update_notifier: "false",
  };
}

async function waitReady(url, child) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`verdaccio exited (${child.exitCode})`);
    try {
      const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      const res = await fetch(`${url}-/ping`, { signal });
      if (res.ok && Date.now() < deadline) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`verdaccio did not answer ${url}-/ping in ${READY_TIMEOUT_MS} ms`);
}

async function addUser(url) {
  const name = "matrix";
  const res = await fetch(`${url}-/user/org.couchdb.user:${name}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name,
      password: "matrix-password",
      type: "user",
      roles: [],
      date: new Date().toISOString(),
    }),
  });
  const body = await res.json();
  if (!body.token) throw new Error(`verdaccio refused the test user (${res.status})`);
  return body.token;
}

/** A publishable copy of the built package at `version` (dist/ plus a minimal package.json). */
function packageDir(ctx, dir, version) {
  const src = JSON.parse(readFileSync(path.join(ctx.repoRoot, "package.json"), "utf8"));
  mkdirSync(dir, { recursive: true });
  cpSync(path.join(ctx.repoRoot, "dist"), path.join(dir, "dist"), { recursive: true });
  const { name, type, dependencies, engines, license } = src;
  // Only the server bin: the copy carries dist/ and nothing else.
  const bin = { "antigravity-mcp": "dist/index.js" };
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name, version, type, bin, dependencies, engines, license }, null, 2),
  );
  return dir;
}

/**
 * Runs the stale-packument cell. Returns its failed checks; throws when the registry
 * itself cannot be set up (the caller reports that as a failed cell, never a pass).
 */
export async function runStalePackumentCell(ctx, dir) {
  if (!existsSync(path.join(ctx.repoRoot, "dist", "index.js"))) {
    throw new Error("dist/index.js is missing; run `npm run build` first");
  }
  mkdirSync(dir, { recursive: true });
  const baseEnv = onlineNpmEnv(process.env);
  const bin = installVerdaccio(ctx.realTools.npm, baseEnv);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  const regDir = path.join(dir, "registry");
  mkdirSync(regDir, { recursive: true });
  const configFile = path.join(regDir, "config.yaml");
  writeFileSync(configFile, verdaccioConfig(regDir, port, ctx.pkg.name));
  const server = spawn(process.execPath, [bin, "--config", configFile], {
    stdio: ["ignore", "ignore", "pipe"],
    env: baseEnv,
  });
  let serverErr = "";
  server.stderr.on("data", (d) => (serverErr += d));
  try {
    await waitReady(url, server).catch((err) => {
      throw new Error(`${err.message}\n${serverErr}`);
    });
    const token = await addUser(url);
    const npmrc = path.join(regDir, "npmrc");
    writeFileSync(npmrc, `registry=${url}\n//127.0.0.1:${port}/:_authToken=${token}\n`);
    const cache = path.join(dir, "npm-cache");
    // Publishing authenticates through its own cache; the cell's cache sees only
    // anonymous reads, as on a user's machine (npm does not reuse an authenticated
    // response for an anonymous request).
    const publishEnv = {
      ...baseEnv,
      npm_config_userconfig: npmrc,
      npm_config_cache: path.join(regDir, "publish-cache"),
    };
    const anonymousNpmrc = path.join(regDir, "anonymous-npmrc");
    writeFileSync(anonymousNpmrc, "");
    const readEnv = { ...baseEnv, npm_config_userconfig: anonymousNpmrc, npm_config_cache: cache };
    const older = `${ctx.pkg.version}-matrix.1`;
    const newer = `${ctx.pkg.version}-matrix.2`;
    const publish = (version) =>
      npm(
        ctx.realTools.npm,
        [
          "publish",
          packageDir(ctx, path.join(regDir, `pkg-${version}`), version),
          "--tag",
          "matrix",
          "--ignore-scripts",
          "--registry",
          url,
        ],
        publishEnv,
      );
    publish(older);
    // Prime the cache the way earlier starts of release N did: npx and npm view read the
    // full packument, npm install the abbreviated one.
    npm(
      ctx.realTools.npm,
      ["view", `${ctx.pkg.name}@${older}`, "version", "--registry", url],
      readEnv,
    );
    const primed = path.join(dir, "primed");
    mkdirSync(primed);
    writeFileSync(path.join(primed, "package.json"), JSON.stringify({ private: true }));
    npm(
      ctx.realTools.npm,
      [
        "install",
        "--prefix",
        primed,
        `${ctx.pkg.name}@${older}`,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--registry",
        url,
      ],
      readEnv,
    );
    publish(newer);

    const tree = path.join(dir, "tree");
    cpSync(ctx.trees.tag, tree, { recursive: true });
    const pkgFile = path.join(tree, "package.json");
    writeFileSync(
      pkgFile,
      JSON.stringify({ ...JSON.parse(readFileSync(pkgFile, "utf8")), version: newer }, null, 2),
    );
    // Neutral cwd and no global: only the cached packument can break this start.
    const cell = {
      tree: "registry",
      cwd: "neutral",
      global: "none",
      npmrc: "env-prefer-offline",
      cache: "cold",
      network: "open",
    };
    const cellCtx = {
      ...ctx,
      pkg: { ...ctx.pkg, version: newer },
      trees: { ...ctx.trees, registry: tree },
      registry: url,
    };
    const world = buildWorld(cellCtx, cell, path.join(dir, "world"));
    world.env.npm_config_cache = cache;
    const run = await startPlugin(ctx.pluginCommand(tree), world, {
      serve: true,
      timeoutMs: 240_000,
    });
    writeFileSync(path.join(dir, "stderr.log"), run.stderr);
    const failures = judge(cellCtx, { serve: true, source: "install", npm: 1 }, run, world);
    if (/ETARGET|No matching version/.test(run.stderr))
      failures.unshift("npm trusted the stale cached packument (ETARGET)");
    return failures;
  } finally {
    server.kill("SIGTERM");
  }
}
