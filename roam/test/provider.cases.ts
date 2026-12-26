import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { access, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import {
  type Api,
  BACKGROUND_CONTEXT as context,
  defineFacet,
  type KindName,
  type Model,
  type RegistryTable,
} from "@earendil-works/pi-roam/v1";
import type { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { thingInterface } from "@earendil-works/pi-roam/v1/server";
import { ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import {
  builtInPlugin,
  ids,
  kindServer,
  owner,
  person,
  pluginFacet,
} from "@earendil-works/pi-roam/v1/testing";
import { normalizeContext } from "@earendil-works/pi-roam/v1/worker";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { Antigravity, messages } from "../contract.ts";

const plugin = dirname(import.meta.dirname);
const packageDir = dirname(plugin);
const root = await mkdtemp(join(tmpdir(), "pi-antigravity-"));
before(async () => {
  process.env.AGY_PATH = join(packageDir, "test/fixtures/fake-acp.mjs");
  process.env.AGY_PI_HOME = join(root, "home");
  await access(process.env.AGY_PATH);
  await mkdir(process.env.AGY_PI_HOME, { mode: 0o700 });
  // Chord discovers the built-ins' contracts and this package's sibling dist/ in a single root.
  await symlink(dirname(builtInPlugin("providers")), join(root, "builtin"), "dir");
  await symlink(packageDir, join(root, "antigravity"), "dir");
});
after(() => rm(root, { recursive: true, force: true }));

function byKind<T extends { kind: KindName }>(table: RegistryTable<readonly T[]>) {
  return new Map(
    table.flatMap(({ value, plugin }) =>
      value.map((item) => [item.kind, { value: item, plugin }] as const),
    ),
  );
}

async function setup(t: TestContext) {
  const { name, facet } = await pluginFacet(plugin, "server", context, { root });
  const worker = await pluginFacet(plugin, "worker", context, { root });
  const server = await kindServer({ name, root: plugin, server: facet }, Antigravity, context, [
    {
      name: "test.providers",
      facet: defineFacet((host) => {
        thingInterface(host, ModelProvider, { restrict: true });
        host.serve(ModelDefinitions, { compose: byKind });
        host.serve(ModelProviderCode, { compose: byKind });
      }),
    },
    { name: "test.worker", facet: worker.facet },
  ]);
  t.after(() => server.close());
  const maker = await owner(server, context);
  const agent = { kind: "worker" as const, session: ids.session("test-session") };
  const workspace = server.pi;
  const make = (by: typeof maker) =>
    server.things.make(
      {
        kind: Antigravity.name,
        name: "Antigravity",
        workspace,
        input: {},
        by: { kind: "person", person: by.person },
      },
      context,
    );
  const provider = ids.thing(await make(maker), Antigravity);
  await server.role(workspace, provider, { kind: "agent", session: agent.session }, "viewer");
  return {
    host: server.host,
    server,
    workspace,
    provider,
    maker,
    agent,
    make,
  };
}

// Roam's modelProviderCases requires a second reader throughout. This provider blocks that setup.
test("only the owner manages refresh, and only a permitted agent obtains request auth", async (t) => {
  const { server, workspace, provider, maker, agent } = await setup(t);
  const visitor = await person(server, { name: "Visitor" }, context);
  await assert.rejects(server.holding(visitor, workspace, provider, async () => {}));
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    assert.equal(ref.authorize, undefined);
    assert.equal(ref.info.value.status, "signedIn");
    assert.deepEqual(ref.promptCache.value, { retention: "short", warm: true });
    await ref.refreshModels!({}, ctx);
    assert.equal(ref.modelsRefreshedAt.value.kind, "refreshed");
    assert.deepEqual(await ref.setPromptCache!({ warm: false }, ctx), {
      retention: "short",
      warm: false,
    });
  });
  await server.holding(agent, workspace, provider, async (ref) => {
    assert.equal(ref.setPromptCache, undefined);
    assert.equal(ref.refreshModels, undefined);
    assert.equal(ref.signInAgain, undefined);
  });
});

test("access elsewhere on the Pi blocks a held provider and new setups", async (t) => {
  const { host, server, workspace, provider, maker, agent, make } = await setup(t);
  await server.holding(agent, workspace, provider, async (ref, ctx) => {
    const offered = ref.models.value.rows[0]!.model;
    const definitions = (await host.registry(ModelDefinitions, ctx)).value.get(
      Antigravity.name,
    )!.value;
    await ref.authorize!({}, ctx);
    const elsewhere = await server.workspace(ids.session("another"));
    await server.person("Second person", elsewhere);
    await assert.rejects(ref.authorize!({}, ctx), /single-user/);
    await assert.rejects(make(maker), /single-user/);
    assert.equal(await definitions.definition(provider, offered, ctx), undefined);
    assert.deepEqual(ref.models.value.rows, []);
    assert.equal(ref.modelsRefreshedAt.value.kind, "none");
    assert.deepEqual(ref.info.value.catalog, {
      kind: "failed",
      message: messages.message("personal"),
      details: "",
    });
    await server.holding(maker, workspace, provider, async (held, scope) => {
      await assert.rejects(held.refreshModels!({}, scope), /single-user/);
      await assert.rejects(held.setPromptCache!({ warm: false }, scope), /single-user/);
    });
  });
});

test("a workspace admin cannot add the device account without Pi ownership", async (t) => {
  const { server, workspace, make } = await setup(t);
  const reader = await server.person("Reader");
  await server.role(workspace, workspace, { kind: "person", person: reader.person }, "admin");
  await assert.rejects(make(reader), /Only a Pi owner/);
});

test("the discovered model reaches the worker without a forwarded login", async (t) => {
  const { host, server, workspace, provider, agent } = await setup(t);
  await server.holding(agent, workspace, provider, async (ref, ctx) => {
    const models = ref.models.value.rows.map(({ model }) => model).sort();
    assert.deepEqual(models, ["gemini-4-neon", "gpt-oss-120b-medium"]);
    const family = ref.models.value.rows.find((row) => row.model === "gemini-4-neon");
    assert.deepEqual(family?.thinkingLevels, ["low", "high"]);
    const request = await ref.authorize!({}, ctx);
    assert.deepEqual(request.auth, {});
    assert.deepEqual(request.env, {});
    const definitions = (await host.registry(ModelDefinitions, ctx)).value.get(
      Antigravity.name,
    )!.value;
    const code = (await host.registry(ModelProviderCode, ctx)).value.get(Antigravity.name)!.value;
    const model = (await definitions.definition(
      provider,
      models[0]!,
      ctx,
    )) as unknown as Model<Api>;
    assert.equal(model.id, models[0]);
    assert.equal(model.api, "antigravity");
    assert.equal(await definitions.definition(provider, ids.model("unknown"), ctx), undefined);
    const runtime = await code.load();
    const reply = await runtime
      .streamSimple(
        model,
        normalizeContext({
          messages: [{ role: "user", content: "pi-smoke", timestamp: Date.now() }],
        }),
      )
      .result();
    assert.equal(reply.stopReason, "stop", reply.errorMessage);
    assert.equal(
      reply.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join(""),
      "pi-ok",
    );
    const read = await runtime
      .streamSimple(
        model,
        normalizeContext({
          messages: [{ role: "user", content: "pi-read-direct", timestamp: Date.now() }],
          tools: [
            {
              name: "read",
              description: "Read a file",
              parameters: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
          ],
        }),
      )
      .result();
    assert.equal(read.stopReason, "error");
    assert.ok(!read.content.some((block) => block.type === "toolCall"));
  });
});

test("failed discovery clears the picker until an admin refreshes", async (t) => {
  const { server, workspace, provider, agent, maker } = await setup(t);
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    const original = process.env.AGY_PATH!;
    try {
      process.env.AGY_PATH = join(root, "missing-agy");
      await assert.rejects(ref.refreshModels!({}, ctx), /model discovery failed/);
      assert.deepEqual(ref.info.value.catalog, {
        kind: "failed",
        message: messages.message("unavailable"),
        details: "",
      });
      assert.deepEqual(ref.models.value.rows, []);
      await server.holding(agent, workspace, provider, async (worker, scope) => {
        await assert.rejects(worker.authorize!({}, scope), /model discovery failed/);
      });
    } finally {
      process.env.AGY_PATH = original;
    }
    await ref.refreshModels!({}, ctx);
    assert.equal(ref.info.value.catalog.kind, "listed");
    assert.equal(ref.models.value.rows.length, 2);
  });
});

const warning =
  "Could not confirm Antigravity shutdown. Inspect running processes before retrying. " +
  "Cannot remove the private agy session directory.";

function failCleanup(t: TestContext, only?: "shutdown" | "directory") {
  const kill = process.kill;
  const remove = fs.rmSync;
  // Finish both real operations before simulating the two failures.
  t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number) => {
    const result = kill(pid, signal);
    if (only !== "directory" && pid < 0 && signal === "SIGKILL")
      throw new Error("private process details");
    return result;
  });
  t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    remove(path, options);
    if (
      only !== "shutdown" &&
      typeof path === "string" &&
      path.startsWith(join(tmpdir(), "agy-pi-"))
    )
      throw new Error("private path " + path);
  });
  syncBuiltinESMExports();
  const restore = () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

test("each recovery action appears once across successive discovery failures", async (t) => {
  const { server, workspace, provider, maker } = await setup(t);
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    for (const only of ["directory", "shutdown", undefined] as const) {
      const restore = failCleanup(t, only);
      try {
        await assert.rejects(ref.refreshModels!({}, ctx), /private agy session directory/);
      } finally {
        restore();
      }
    }
    assert.deepEqual(ref.info.value.catalog, {
      kind: "failed",
      message: messages.message("cleanup", warning),
      details: "",
    });
  });
});

test("startup and refresh show both cleanup warnings without private errors", async (t) => {
  const restore = failCleanup(t);
  const { server, workspace, provider, maker, agent } = await setup(t);
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    function checkFailure() {
      const catalog = ref.info.value.catalog;
      assert.deepEqual(catalog, {
        kind: "failed",
        message: messages.message("cleanup", warning),
        details: "",
      });
      assert.deepEqual(ref.models.value.rows, []);
    }
    checkFailure();
    await assert.rejects(
      ref.refreshModels!({}, ctx),
      /Inspect running processes.*private agy session directory/,
    );
    checkFailure();
    await assert.rejects(
      ref.signInAgain!({ attempt: "no-such-attempt" as AttemptId }, ctx),
      /Inspect running processes/,
    );
    await server.holding(agent, workspace, provider, async (worker, scope) => {
      await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
    });
    restore();
    await ref.refreshModels!({}, ctx);
    assert.equal(ref.info.value.catalog.kind, "listed");
    assert.equal(ref.models.value.rows.length, 2);
  });
});

test("sharing during refresh hides cleanup warnings until the owner is alone again", async (t) => {
  const { server, workspace, provider, maker, agent } = await setup(t);
  const reader = await person(server, { name: "Reader" }, context);
  const party = { kind: "person" as const, person: reader.person };
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    assert.equal(ref.models.value.rows.length, 2);
    // Hold the fixture's first ACP reply until the role change reaches this live catalog.
    const paused = Promise.withResolvers<() => void>();
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
      const child = spawn(file, args, options);
      if (file === process.env.AGY_PATH)
        child.once("spawn", () => {
          const stream = child.stdout!.pause();
          paused.resolve(() => stream.resume());
        });
      return child;
    });
    const restore = failCleanup(t);
    const refresh = assert.rejects(ref.refreshModels!({}, ctx), /single-user/);
    const resume = await Promise.race([
      paused.promise,
      refresh.then(() => assert.fail("refresh finished before the fixture started")),
    ]);
    try {
      await server.role(workspace, provider, party, "viewer");
      assert.equal(ref.modelsRefreshedAt.value.kind, "none");
    } finally {
      resume();
    }
    await refresh;
    restore();
    await server.holding(reader, workspace, provider, async (shared) => {
      assert.deepEqual(shared.info.value.catalog, {
        kind: "failed",
        message: messages.message("personal"),
        details: "",
      });
      assert.deepEqual(shared.models.value.rows, []);
    });
    await server.holding(agent, workspace, provider, async (worker, scope) => {
      await assert.rejects(worker.authorize!({}, scope), /single-user/);
      await server.role(workspace, provider, party, undefined);
      await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
    });
    assert.deepEqual(ref.models.value.rows, []);
  });
  // Reopen after the last holder leaves. Chord can discard the catalog between visits.
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    assert.deepEqual(ref.info.value.catalog, {
      kind: "failed",
      message: messages.message("cleanup", warning),
      details: "",
    });
    assert.deepEqual(ref.models.value.rows, []);
    const original = process.env.AGY_PATH!;
    try {
      // No child starts. A directory-only failure must not erase the earlier shutdown warning.
      process.env.AGY_PATH = join(root, "missing-agy");
      const restore = failCleanup(t);
      await assert.rejects(
        ref.refreshModels!({}, ctx),
        /Inspect running processes.*private agy session directory/,
      );
      restore();
    } finally {
      process.env.AGY_PATH = original;
    }
    await ref.refreshModels!({}, ctx);
    assert.equal(ref.info.value.catalog.kind, "listed");
    assert.equal(ref.models.value.rows.length, 2);
    await server.holding(agent, workspace, provider, async (worker, scope) => {
      await worker.authorize!({}, scope);
    });
  });
});
