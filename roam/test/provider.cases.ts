import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { access, mkdtemp, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import {
  type Api,
  BACKGROUND_CONTEXT as context,
  type Ctx,
  defineFacet,
  type KindName,
  type Model,
  type PiRoamPrincipal,
  type RegistryTable,
} from "@earendil-works/pi-roam/v1";
import type { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { type ModelId, ModelProvider } from "@earendil-works/pi-roam/v1/providers";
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
  await access(process.env.AGY_PATH);
  // Chord discovers the built-ins' contracts and this package's sibling dist/ in a single root.
  await symlink(dirname(builtInPlugin("providers")), join(root, "builtin"), "dir");
  await symlink(packageDir, join(root, "antigravity"), "dir");
});
beforeEach(async () => {
  process.env.AGY_PI_HOME = await mkdtemp(join(root, "home-"));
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

const shutdown =
  "Could not confirm Antigravity shutdown. Inspect running processes. " +
  "After confirming exit, remove the matching empty pi-shutdown- file in AGY_PI_HOME before retrying.";
const directory = "Cannot remove the private agy session directory.";
const warning = shutdown + " " + directory;
const abandoned =
  "Cannot confirm the previous Pi session is still supervised. Inspect running processes. " +
  "After confirming exit, remove the abandoned pi-shutdown- file in AGY_PI_HOME before retrying.";

async function onlyMarker() {
  const home = process.env.AGY_PI_HOME!;
  const files = (await readdir(home)).filter((file) => file.startsWith("pi-shutdown-"));
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^pi-shutdown-[0-9a-f-]{36}(?:\.directory)?$/);
  return join(home, files[0]!);
}

async function incident() {
  const file = await onlyMarker();
  assert.equal(fs.lstatSync(file).size, 0);
  return file;
}

function countStarts(t: TestContext) {
  const spawn = t.mock.method(childProcess, "spawn");
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  return () => spawn.mock.calls.filter((call) => call.arguments[0] === process.env.AGY_PATH).length;
}

function failCleanup(t: TestContext, only?: "shutdown" | "directory") {
  const kill = process.kill;
  const remove = fs.rmSync;
  // Finish both real operations before simulating the two failures.
  t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number) => {
    if (only === "directory" || pid >= 0 || signal !== "SIGKILL") return kill(pid, signal);
    try {
      kill(pid, signal);
    } catch {
      // The group is already gone.
    }
    // The system never confirms it, however often it is asked.
    throw new Error("private process details");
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

type Fixture = Awaited<ReturnType<typeof setup>>;

async function holdModel(
  host: Fixture["host"],
  provider: Fixture["provider"],
  offered: ModelId,
  scope: Ctx<PiRoamPrincipal>,
) {
  const definitions = (await host.registry(ModelDefinitions, scope)).value.get(
    Antigravity.name,
  )!.value;
  const code = (await host.registry(ModelProviderCode, scope)).value.get(Antigravity.name)!.value;
  const model = (await definitions.definition(provider, offered, scope)) as unknown as Model<Api>;
  const runtime = await code.load();
  return {
    definitions,
    ask: () =>
      runtime
        .streamSimple(
          model,
          normalizeContext({
            messages: [{ role: "user", content: "pi-smoke", timestamp: Date.now() }],
          }),
        )
        .result(),
  };
}

test("concurrent refresh cannot clear a previous unconfirmed shutdown", async (t) => {
  const { host, server, workspace, provider, maker, agent } = await setup(t);
  await server.holding(agent, workspace, provider, async (worker, scope) => {
    const offered = worker.models.value.rows[0]!.model;
    const { definitions, ask } = await holdModel(host, provider, offered, scope);
    await worker.authorize!({}, scope);
    await server.holding(maker, workspace, provider, async (ref, ctx) => {
      const restore = failCleanup(t, "shutdown");
      await assert.rejects(ref.refreshModels!({}, ctx), /Inspect running processes/);
      restore();
      const starts = countStarts(t);
      const attempts = await Promise.allSettled([
        ref.refreshModels!({}, ctx),
        ref.refreshModels!({}, ctx),
      ]);
      assert.equal(starts(), 0);
      assert.deepEqual(
        attempts.map((result) => result.status),
        ["rejected", "rejected"],
      );
      assert.deepEqual(ref.models.value.rows, []);
      await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
      assert.equal(await definitions.definition(provider, offered, scope), undefined);
      // Dispatch with a model and authorization acquired before the shutdown incident.
      const reply = await ask();
      assert.equal(reply.stopReason, "error");
      assert.equal(reply.errorMessage, shutdown);
      assert.equal(starts(), 0);
      await unlink(await incident());
      await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
      await Promise.all([ref.refreshModels!({}, ctx), ref.refreshModels!({}, ctx)]);
      assert.equal(starts(), 1);
      await worker.authorize!({}, scope);
    });
  });
});

test("directory cleanup alone does not require shutdown recovery", async (t) => {
  const { server, workspace, provider, maker } = await setup(t);
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    const restore = failCleanup(t, "directory");
    await assert.rejects(ref.refreshModels!({}, ctx), /private agy session directory/);
    restore();
    assert.deepEqual(ref.info.value.catalog, {
      kind: "failed",
      message: messages.message("cleanup", directory),
      details: "",
    });
    await ref.refreshModels!({}, ctx);
    assert.equal(ref.models.value.rows.length, 2);
  });
});

test("a legacy reservation without a verifiable owner blocks discovery and held workers", async (t) => {
  const { host, server, workspace, provider, maker, agent } = await setup(t);
  await server.holding(agent, workspace, provider, async (worker, scope) => {
    const offered = worker.models.value.rows[0]!.model;
    const { ask } = await holdModel(host, provider, offered, scope);
    await worker.authorize!({}, scope);
    const file = join(process.env.AGY_PI_HOME!, "pi-shutdown-" + randomUUID());
    // An older host that exited abruptly left its one-byte reservation in place.
    await writeFile(file, "1", { flag: "wx", mode: 0o600 });
    const starts = countStarts(t);
    await server.holding(maker, workspace, provider, async (ref, ctx) => {
      await assert.rejects(ref.refreshModels!({}, ctx), /still supervised/);
      assert.deepEqual(ref.info.value.catalog, {
        kind: "failed",
        message: messages.message("cleanup", abandoned),
        details: "",
      });
      assert.deepEqual(ref.models.value.rows, []);
      await assert.rejects(worker.authorize!({}, scope), /still supervised/);
      const reply = await ask();
      assert.equal(reply.stopReason, "error");
      assert.equal(reply.errorMessage, abandoned);
      assert.equal(starts(), 0);
      await unlink(file);
      await assert.rejects(worker.authorize!({}, scope), /still supervised/);
      await ref.refreshModels!({}, ctx);
      assert.equal(starts(), 1);
      await worker.authorize!({}, scope);
    });
  });
});

test("model lookup clears stale models when the shared shutdown state cannot be checked", async (t) => {
  const { host, server, workspace, provider, agent } = await setup(t);
  await server.holding(agent, workspace, provider, async (worker, scope) => {
    const offered = worker.models.value.rows[0]!.model;
    const { definitions } = await holdModel(host, provider, offered, scope);
    const file = join(process.env.AGY_PI_HOME!, "pi-shutdown-" + randomUUID());
    await writeFile(file, "private data", { flag: "wx", mode: 0o600 });
    assert.equal(await definitions.definition(provider, offered, scope), undefined);
    assert.deepEqual(worker.models.value.rows, []);
    await assert.rejects(worker.authorize!({}, scope), /Cannot check for unresolved/);
    assert.deepEqual(worker.info.value.catalog, {
      kind: "failed",
      message: messages.message(
        "cleanup",
        "Cannot check for unresolved Antigravity shutdowns. Verify AGY_PI_HOME and its permissions.",
      ),
      details: "",
    });
  });
});

test("a worker shutdown blocks existing and newly opened providers for the same login", async (t) => {
  const { host, server, workspace, provider, agent, maker } = await setup(t);
  await server.holding(agent, workspace, provider, async (worker, scope) => {
    const offered = worker.models.value.rows[0]!.model;
    const { ask } = await holdModel(host, provider, offered, scope);
    await worker.authorize!({}, scope);
    const restore = failCleanup(t);
    const reply = await ask();
    restore();
    assert.equal(reply.errorMessage, warning);
    const first = await incident();
    const starts = countStarts(t);
    await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
    assert.deepEqual(worker.models.value.rows, []);
    const next = await setup(t);
    await next.server.holding(next.maker, next.workspace, next.provider, async (ref, ctx) => {
      assert.deepEqual(ref.info.value.catalog, {
        kind: "failed",
        message: messages.message("cleanup", warning),
        details: "",
      });
      await assert.rejects(ref.refreshModels!({}, ctx), /Inspect running processes/);
      assert.equal(starts(), 0);
      await unlink(first);
      await ref.refreshModels!({}, ctx);
      assert.equal(starts(), 1);
    });
    await server.holding(maker, workspace, provider, async (ref, ctx) => {
      await ref.refreshModels!({}, ctx);
      await worker.authorize!({}, scope);
      const failAgain = failCleanup(t, "shutdown");
      await assert.rejects(ref.refreshModels!({}, ctx), /Inspect running processes/);
      failAgain();
      const second = await incident();
      assert.notEqual(first, second);
      await assert.rejects(unlink(first), { code: "ENOENT" });
      await assert.rejects(ref.refreshModels!({}, ctx), /Inspect running processes/);
      await access(second);
      await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
    });
  });
});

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
    await unlink(await incident());
    await ref.refreshModels!({}, ctx);
    assert.equal(ref.info.value.catalog.kind, "listed");
    assert.equal(ref.models.value.rows.length, 2);
  });
});

function pauseDiscovery(t: TestContext) {
  // Hold the fixture's first ACP reply until the test changes the shared state.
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
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return paused.promise;
}

test("a live Roam host cannot vouch for a session whose reservation handle closed", async (t) => {
  const { server, workspace, provider, maker, agent } = await setup(t);
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    const paused = pauseDiscovery(t);
    const refresh = ref.refreshModels!({}, ctx);
    const resume = await Promise.race([
      paused,
      refresh.then(() => assert.fail("refresh finished before the fixture started")),
    ]);
    let file: string;
    let reservation: Buffer;
    try {
      file = await onlyMarker();
      reservation = fs.readFileSync(file);
      await server.holding(agent, workspace, provider, async (worker, scope) => {
        await worker.authorize!({}, scope);
      });
    } finally {
      resume();
    }
    await refresh;
    // Recreate the residue of an exited worker without terminating the host or its children.
    await writeFile(file, reservation, { flag: "wx", mode: 0o600 });
    await server.holding(agent, workspace, provider, async (worker, scope) => {
      await assert.rejects(worker.authorize!({}, scope), /still supervised/);
    });
    assert.deepEqual(ref.models.value.rows, []);
    assert.deepEqual(ref.info.value.catalog, {
      kind: "failed",
      message: messages.message("cleanup", abandoned),
      details: "",
    });
  });
});

test("a successful discovery cannot override an incident created by another client during refresh", async (t) => {
  const { server, workspace, provider, maker, agent } = await setup(t);
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    const paused = pauseDiscovery(t);
    const refresh = assert.rejects(ref.refreshModels!({}, ctx), /Inspect running processes/);
    const resume = await Promise.race([
      paused,
      refresh.then(() => assert.fail("refresh finished before the fixture started")),
    ]);
    try {
      await writeFile(join(process.env.AGY_PI_HOME!, "pi-shutdown-" + randomUUID()), "", {
        flag: "wx",
        mode: 0o600,
      });
    } finally {
      resume();
    }
    await refresh;
    assert.deepEqual(ref.models.value.rows, []);
    await server.holding(agent, workspace, provider, async (worker, scope) => {
      await assert.rejects(worker.authorize!({}, scope), /Inspect running processes/);
    });
  });
});

test("sharing during refresh hides cleanup warnings until the owner is alone again", async (t) => {
  const { server, workspace, provider, maker, agent } = await setup(t);
  const reader = await person(server, { name: "Reader" }, context);
  const party = { kind: "person" as const, person: reader.person };
  await server.holding(maker, workspace, provider, async (ref, ctx) => {
    assert.equal(ref.models.value.rows.length, 2);
    const paused = pauseDiscovery(t);
    const restore = failCleanup(t);
    const refresh = assert.rejects(ref.refreshModels!({}, ctx), /single-user/);
    const resume = await Promise.race([
      paused,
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
    await assert.rejects(
      ref.refreshModels!({}, ctx),
      /Inspect running processes.*private agy session directory/,
    );
    await unlink(await incident());
    // Once the owner confirms shutdown, preserve the directory issue through an unrelated failure.
    const original = process.env.AGY_PATH!;
    try {
      process.env.AGY_PATH = join(root, "missing-agy");
      await assert.rejects(ref.refreshModels!({}, ctx), /private agy session directory/);
      assert.deepEqual(ref.info.value.catalog, {
        kind: "failed",
        message: messages.message("cleanup", directory),
        details: "",
      });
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
