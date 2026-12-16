import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { githubApi, promoteStable } from "../scripts/promote-stable.mjs";
import { tempDir, writePrebuilt } from "./launcher-fixtures.js";

const REPO = "PyModel/antigravity-mcp";
const NAME = "@pymodel/antigravity-mcp";

interface Commit {
  parents: string[];
  tree: Record<string, string>;
  message: string;
}

/** An in-memory GitHub: just the git data and compare endpoints promote-stable uses. */
function fakeGitHub() {
  const commits = new Map<string, Commit>();
  const trees = new Map<string, Record<string, string>>();
  const refs = new Map<string, string>();
  const tags = new Map<string, string>();
  const writes: string[] = [];
  let n = 0;
  const id = (prefix: string) => createHash("sha1").update(`${prefix}${n++}`).digest("hex");
  const ancestors = (sha: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length) {
      const s = stack.pop()!;
      if (seen.has(s)) continue;
      seen.add(s);
      stack.push(...(commits.get(s)?.parents ?? []));
    }
    return seen;
  };
  const commit = (parents: string[], tree: Record<string, string>, message = "commit") => {
    const sha = id("c");
    const treeSha = id("t");
    trees.set(treeSha, tree);
    commits.set(sha, { parents, tree, message });
    return { sha, treeSha };
  };
  const treeShaOf = (sha: string) =>
    [...trees.entries()].find(([, t]) => t === commits.get(sha)!.tree)![0];

  const api = async (method: string, route: string, body?: Record<string, unknown>) => {
    const r = `/repos/${REPO}`;
    const rest = route.slice(r.length);
    if (method !== "GET") writes.push(`${method} ${rest}`);
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/commits\/(.+)$/.exec(rest))) {
      const sha = tags.get(m[1]) ?? (commits.has(m[1]) ? m[1] : undefined);
      return sha ? { sha } : undefined;
    }
    if (method === "GET" && (m = /^\/git\/commits\/(\w+)$/.exec(rest))) {
      const c = commits.get(m[1])!;
      return {
        sha: m[1],
        message: c.message,
        parents: c.parents.map((sha) => ({ sha })),
        tree: { sha: treeShaOf(m[1]) },
      };
    }
    if (method === "GET" && (m = /^\/git\/trees\/(\w+)$/.exec(rest))) {
      const top = new Set(Object.keys(trees.get(m[1])!).map((p) => p.split("/")[0]));
      return { tree: [...top].map((p) => ({ path: p })) };
    }
    if (method === "GET" && rest === "/git/ref/heads/stable") {
      const sha = refs.get("stable");
      return sha ? { object: { sha } } : undefined;
    }
    if (method === "GET" && (m = /^\/compare\/(\w+)\.\.\.(\w+)$/.exec(rest))) {
      const [base, head] = [m[1], m[2]];
      const status =
        base === head
          ? "identical"
          : ancestors(head).has(base)
            ? "ahead"
            : ancestors(base).has(head)
              ? "behind"
              : "diverged";
      const bt = commits.get(base)!.tree;
      const ht = commits.get(head)!.tree;
      const files = Object.keys(ht)
        .filter((p) => bt[p] !== ht[p])
        .map((p) => ({ filename: p, status: bt[p] === undefined ? "added" : "modified" }));
      return { status, files };
    }
    if (method === "POST" && rest === "/git/blobs") {
      return { sha: createHash("sha1").update(String(body!.content)).digest("hex") };
    }
    if (method === "POST" && rest === "/git/trees") {
      const base = trees.get(String(body!.base_tree))!;
      const tree = { ...base };
      for (const e of body!.tree as { path: string; sha: string }[]) tree[e.path] = e.sha;
      const sha = id("t");
      trees.set(sha, tree);
      return { sha };
    }
    if (method === "POST" && rest === "/git/commits") {
      const sha = id("c");
      commits.set(sha, {
        parents: body!.parents as string[],
        tree: trees.get(String(body!.tree))!,
        message: String(body!.message),
      });
      return { sha };
    }
    if (method === "PATCH" && rest === "/git/refs/heads/stable") {
      expect(body!.force).toBe(false);
      if (!ancestors(String(body!.sha)).has(refs.get("stable")!))
        throw new Error("422 not a fast-forward");
      refs.set("stable", String(body!.sha));
      return {};
    }
    if (method === "POST" && rest === "/git/refs") {
      refs.set("stable", String(body!.sha));
      return {};
    }
    throw new Error(`unexpected ${method} ${route}`);
  };
  return { api, commits, refs, tags, writes, commit, ancestors };
}

/** A tag checkout of `version` with a built plugin-runtime/ and root .gitattributes. */
function checkout(version: string, opts: { tamper?: string; gitattributes?: string | null } = {}) {
  const root = tempDir("agy-promote-");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: NAME, version }));
  if (opts.gitattributes !== null) {
    writeFileSync(
      path.join(root, ".gitattributes"),
      opts.gitattributes ?? "plugin-runtime/** -text\n",
    );
  }
  writePrebuilt(root, { version, tamper: opts.tamper });
  return root;
}

function history() {
  const gh = fakeGitHub();
  const v1 = gh.commit([], {
    ".gitattributes": "ga",
    "package.json": "a",
    "scripts/launch-mcp.mjs": "l1",
  });
  const v2 = gh.commit([v1.sha], {
    ".gitattributes": "ga",
    "package.json": "b",
    "scripts/launch-mcp.mjs": "l2",
  });
  const v3 = gh.commit([v2.sha], {
    ".gitattributes": "ga",
    "package.json": "c",
    "scripts/launch-mcp.mjs": "l3",
  });
  gh.tags.set("v1.0.0", v1.sha);
  gh.tags.set("v1.1.0", v2.sha);
  gh.tags.set("v1.2.0", v3.sha);
  return { gh, v1, v2, v3 };
}

const quiet = () => {};

describe("promoteStable", () => {
  it("fast-forwards a plain release stable to a two-parent commit of stable and the tag", async () => {
    const { gh, v1, v2 } = history();
    gh.refs.set("stable", v1.sha);
    const result = await promoteStable({
      api: gh.api,
      repo: REPO,
      tag: "v1.1.0",
      pluginRoot: checkout("1.1.0"),
      log: quiet,
    });
    expect(result.action).toBe("advanced");
    const stable = gh.commits.get(gh.refs.get("stable")!)!;
    expect(stable.parents).toEqual([v1.sha, v2.sha]);
    expect(Object.keys(stable.tree).sort()).toEqual(
      [
        ".gitattributes",
        "package.json",
        "plugin-runtime/index.js",
        "plugin-runtime/manifest.json",
        "scripts/launch-mcp.mjs",
      ].sort(),
    );
    expect(stable.tree[".gitattributes"]).toBe("ga");
    expect(stable.tree["package.json"]).toBe("b");
    expect(stable.message).toContain(`Release-Commit: ${v2.sha}`);
    // main (the tag history) never receives the generated files.
    expect(gh.commits.get(v2.sha)!.tree["plugin-runtime/index.js"]).toBeUndefined();
  });

  it("chains releases: the next promotion builds on the previous stable commit", async () => {
    const { gh, v1, v3 } = history();
    gh.refs.set("stable", v1.sha);
    await promoteStable({
      api: gh.api,
      repo: REPO,
      tag: "v1.1.0",
      pluginRoot: checkout("1.1.0"),
      log: quiet,
    });
    const first = gh.refs.get("stable")!;
    const result = await promoteStable({
      api: gh.api,
      repo: REPO,
      tag: "v1.2.0",
      pluginRoot: checkout("1.2.0"),
      log: quiet,
    });
    expect(result.action).toBe("advanced");
    expect(gh.commits.get(gh.refs.get("stable")!)!.parents).toEqual([first, v3.sha]);
    expect(gh.ancestors(gh.refs.get("stable")!).has(v1.sha)).toBe(true);
  });

  it("leaves stable alone for a re-run of the same tag and for an older tag", async () => {
    const { gh, v1 } = history();
    gh.refs.set("stable", v1.sha);
    await promoteStable({
      api: gh.api,
      repo: REPO,
      tag: "v1.2.0",
      pluginRoot: checkout("1.2.0"),
      log: quiet,
    });
    const promoted = gh.refs.get("stable");
    const writes = gh.writes.length;
    expect(
      (
        await promoteStable({
          api: gh.api,
          repo: REPO,
          tag: "v1.2.0",
          pluginRoot: checkout("1.2.0"),
          log: quiet,
        })
      ).action,
    ).toBe("unchanged");
    expect(
      (
        await promoteStable({
          api: gh.api,
          repo: REPO,
          tag: "v1.1.0",
          pluginRoot: checkout("1.1.0"),
          log: quiet,
        })
      ).action,
    ).toBe("unchanged");
    expect(gh.refs.get("stable")).toBe(promoted);
    expect(gh.writes.length).toBe(writes);
  });

  it("refuses a tag that does not descend from the release stable serves", async () => {
    const { gh, v1, v2 } = history();
    const side = gh.commit([v1.sha], { ".gitattributes": "ga", "package.json": "x" });
    gh.tags.set("v1.3.0", side.sha);
    gh.refs.set("stable", v2.sha);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.3.0",
        pluginRoot: checkout("1.3.0"),
        log: quiet,
      }),
    ).rejects.toThrow(/does not descend/);
    expect(gh.refs.get("stable")).toBe(v2.sha);
  });

  it("creates stable from the tag when it does not exist", async () => {
    const { gh, v2 } = history();
    const result = await promoteStable({
      api: gh.api,
      repo: REPO,
      tag: "v1.1.0",
      pluginRoot: checkout("1.1.0"),
      log: quiet,
    });
    expect(result.action).toBe("created");
    expect(gh.commits.get(gh.refs.get("stable")!)!.parents).toEqual([v2.sha]);
  });

  it("refuses an unverified bundle, a hash other than the gated one, and a tag that tracks plugin-runtime/", async () => {
    const { gh, v1, v2 } = history();
    gh.refs.set("stable", v1.sha);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.1.0",
        pluginRoot: checkout("1.1.0", { tamper: "//x" }),
        log: quiet,
      }),
    ).rejects.toThrow(/sha256/);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.1.0",
        pluginRoot: checkout("1.1.0"),
        expectManifestSha256: "0".repeat(64),
        log: quiet,
      }),
    ).rejects.toThrow(/gated/);
    const dirty = gh.commit([v2.sha], { "package.json": "d", "plugin-runtime/index.js": "z" });
    gh.tags.set("v1.4.0", dirty.sha);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.4.0",
        pluginRoot: checkout("1.4.0"),
        log: quiet,
      }),
    ).rejects.toThrow(/main must stay free/);
    expect(gh.writes).toEqual([]);
    expect(gh.refs.get("stable")).toBe(v1.sha);
  });

  it("refuses a tag that does not match package.json", async () => {
    const { gh } = history();
    const root = checkout("1.1.0");
    expect(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version).toBe("1.1.0");
    await expect(
      promoteStable({ api: gh.api, repo: REPO, tag: "v1.2.0", pluginRoot: root, log: quiet }),
    ).rejects.toThrow(/does not match/);
  });

  it("refuses a checkout or tag that does not protect plugin-runtime/** in .gitattributes", async () => {
    const { gh, v1, v2 } = history();
    gh.refs.set("stable", v1.sha);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.1.0",
        pluginRoot: checkout("1.1.0", { gitattributes: null }),
        log: quiet,
      }),
    ).rejects.toThrow(/\.gitattributes/);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.1.0",
        pluginRoot: checkout("1.1.0", { gitattributes: "plugin-runtime/** -text\n* text=auto\n" }),
        log: quiet,
      }),
    ).rejects.toThrow(/\.gitattributes/);
    const noAttrTag = gh.commit([v2.sha], { "package.json": "d", "scripts/launch-mcp.mjs": "l4" });
    gh.tags.set("v1.5.0", noAttrTag.sha);
    await expect(
      promoteStable({
        api: gh.api,
        repo: REPO,
        tag: "v1.5.0",
        pluginRoot: checkout("1.5.0"),
        log: quiet,
      }),
    ).rejects.toThrow(/does not track \.gitattributes/);
    expect(gh.writes).toEqual([]);
    expect(gh.refs.get("stable")).toBe(v1.sha);
  });
});

describe("githubApi", () => {
  const answering = (status: number) =>
    githubApi({
      token: "t",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ message: "Not Found" }), { status })) as typeof fetch,
    });

  it("reads a 404 lookup as absent", async () => {
    await expect(answering(404)("GET", "/repos/o/r/git/ref/heads/stable")).resolves.toBeUndefined();
  });

  it.each(["PATCH", "POST"])("fails a %s answered 404 instead of reporting success", async (m) => {
    await expect(
      answering(404)(m, "/repos/o/r/git/refs/heads/stable", { sha: "x" }),
    ).rejects.toThrow(/failed \(404\)/);
  });
});
