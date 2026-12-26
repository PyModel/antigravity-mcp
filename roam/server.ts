import {
  type Api,
  callerKeyOf,
  defineFacet,
  epochNow,
  invalid,
  type JsonValue,
  method,
  type Model,
  obj,
  oneOf,
  PI_WORKSPACE,
  str,
  unknown,
} from "@earendil-works/pi-roam/v1";
import {
  DEFAULT_PROMPT_CACHE,
  ModelId,
  type ModelProviderInfo,
  ModelsRefreshedAt,
  PromptCache,
  type ProviderTypeId,
} from "@earendil-works/pi-roam/v1/providers";
import { callerOf, OwnerAccess, RolePersons, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
  modelDefinition,
  ModelDefinitions,
  modelInfo,
  modelRows,
  ModelRows,
  setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import {
  cleanupWarning,
  discoverModels,
  recoveryMessage,
  shutdownWarning,
} from "../dist/pi-runtime.js";
import { Antigravity, messages } from "./contract.ts";
import { antigravity } from "./plugin.ts";

const Cache = antigravity.thingValue(Antigravity, "prompt-cache", {
  version: 1,
  schema: PromptCache,
  empty: DEFAULT_PROMPT_CACHE,
});

// All instances use the same local account. The picker and the worker must see the same snapshot.
const Catalog = antigravity.local("catalog", {
  version: 1,
  params: { account: oneOf("local") },
  members: {
    rows: ModelRows,
    status: obj({ refreshedAt: ModelsRefreshedAt, warning: str() }),
    definition: method(obj({ model: ModelId }), unknown()),
    checkShutdown: method(obj({})),
    refresh: method(obj({})),
  },
});

type Snapshot = {
  models: Model<Api>[];
  status: { refreshedAt: ModelsRefreshedAt; warning: string };
};
function unavailable(warning = ""): Snapshot {
  return { models: [], status: { refreshedAt: { kind: "never" }, warning } };
}

const entirePi = { workspace: PI_WORKSPACE };

function personalOnly() {
  return invalid("args", "Antigravity requires a single-user Pi", {
    message: messages.message("personal"),
  });
}

function discoveryMessage(warning: string) {
  return warning ? messages.message("cleanup", warning) : messages.message("unavailable");
}

function discoveryError(warning: string) {
  return invalid("args", warning || "Antigravity model discovery failed", {
    message: discoveryMessage(warning),
  });
}

export default defineFacet((host, self) => {
  // Chord drops the catalog when the last reader leaves. Keep only the safe warning for this host.
  let recovery: ReturnType<typeof cleanupWarning>;
  host.serve(Catalog, (_params, object) => {
    // RolePersons always includes the machine owner, plus anyone with access anywhere on this Pi.
    const people = object.get(RolePersons, entirePi).persons;
    const snapshot = object.writable<Snapshot>(unavailable(recovery?.message));
    const sources = [people, snapshot] as const;
    let pending: Promise<void> | undefined;

    // Another worker or Pi CLI can leave a shutdown marker after this catalog opened.
    // Only a fresh discovery after local owner recovery may restore the picker.
    function blocked(previous = recovery?.issues) {
      const warning = shutdownWarning(previous);
      if (!warning) return false;
      recovery = warning;
      snapshot.set(unavailable(warning.message));
      return true;
    }

    async function discover(signal?: AbortSignal) {
      if (people.value.length !== 1 || blocked()) return;
      // A removed marker resolves only the shutdown. Retain directory guidance until success.
      const issues = ["directory"];
      recovery = recovery?.issues.includes("directory")
        ? { issues, message: recoveryMessage(issues) }
        : undefined;
      let models: Model<Api>[] = [];
      let warning: ReturnType<typeof cleanupWarning>;
      try {
        models = await discoverModels(signal);
      } catch (error) {
        warning = cleanupWarning(error, recovery?.issues);
      }
      // A cancelled refresh must still invalidate stale models on a failed shutdown.
      if (blocked(warning?.issues)) return;
      if (!warning) signal?.throwIfAborted();
      if (people.value.length !== 1 || !models.length) {
        recovery = warning ?? recovery;
        snapshot.set(unavailable(recovery?.message));
        return;
      }
      recovery = undefined;
      snapshot.set({
        models,
        status: { refreshedAt: { kind: "refreshed", at: epochNow() }, warning: "" },
      });
    }

    function refresh(signal?: AbortSignal) {
      // Concurrent requests share one CLI process and the same discovery outcome.
      pending ??= discover(signal).finally(() => {
        pending = undefined;
      });
      return pending;
    }
    // Reopening settings must show the warning before another process starts.
    object.open(
      async (ctx) => {
        if (!recovery) return refresh(ctx.abortSignal);
        if (people.value.length === 1) blocked();
      },
      () => {},
    );
    return {
      rows: modelRows(
        object,
        object.derive(sources, ([members, s]) =>
          members.length === 1 ? s.models.map(modelInfo) : [],
        ),
      ),
      status: object.derive(sources, ([members, s]): Snapshot["status"] =>
        members.length === 1 ? s.status : { refreshedAt: { kind: "none" }, warning: "" },
      ),
      definition: async ({ model }) => {
        if (people.value.length !== 1 || blocked()) return null;
        const match = snapshot.value.models.find(({ id }) => id === model);
        return match ? modelDefinition(match) : null;
      },
      checkShutdown: async () => {
        if (people.value.length !== 1) throw personalOnly();
        blocked();
        return null;
      },
      refresh: async (_args, ctx) => {
        if (people.value.length !== 1) throw personalOnly();
        await refresh(ctx.abortSignal);
        if (people.value.length !== 1) throw personalOnly();
        const { refreshedAt, warning } = snapshot.value.status;
        if (refreshedAt.kind !== "refreshed") throw discoveryError(warning);
        return null;
      },
    };
  });

  thingServer(host, Antigravity, {
    policy: { restrict: {} },
    values: [Cache],
    making: async ({ by }, ctx) => {
      const caller = callerOf(by);
      if (
        caller.kind !== "person" ||
        !(await ctx.get(OwnerAccess, { callerKey: callerKeyOf(caller) })).owner.value
      ) {
        throw invalid("args", "Only a Pi owner can add Antigravity", {
          message: messages.message("ownerOnly"),
        });
      }
      const members = (await ctx.get(RolePersons, entirePi)).persons.value;
      if (members.length !== 1 || members[0] !== caller.person) throw personalOnly();
    },
    implement: ({ thing, self: object }) => {
      const people = object.get(RolePersons, entirePi).persons;
      const catalog = object.get(Catalog, { account: "local" });
      const cache = Cache.at(object, thing);
      return {
        info: object.derive(
          [catalog.status, people],
          ([{ refreshedAt: at, warning }, members]): ModelProviderInfo => ({
            providerType: "antigravity" as ProviderTypeId,
            providerName: "Antigravity",
            method: "oauth",
            status: at.kind === "refreshed" ? "signedIn" : "signInAgain",
            catalog:
              at.kind === "refreshed"
                ? { kind: "listed" }
                : {
                    kind: "failed",
                    message:
                      members.length === 1
                        ? discoveryMessage(warning)
                        : messages.message("personal"),
                    details: "",
                  },
          }),
        ),
        models: object.list("models", catalog.rows).value,
        modelsRefreshedAt: object.derive([catalog.status], ([status]) => status.refreshedAt),
        refreshModels: (_args, ctx) => catalog.refresh({}, ctx),
        promptCache: cache.value,
        setPromptCache: async (change, ctx) => {
          if (people.value.length !== 1) throw personalOnly();
          return setPromptCache(cache, change, ctx);
        },
        signInAgain: async (_args, ctx) => {
          await catalog.checkShutdown({}, ctx);
          if (people.value.length !== 1) throw personalOnly();
          if (catalog.status.value.warning) throw discoveryError(catalog.status.value.warning);
          throw invalid("args", "Sign in locally with agy", { message: messages.message("login") });
        },
        authorize: async (_args, ctx) => {
          await catalog.checkShutdown({}, ctx);
          // An existing session can keep its reference across membership and login changes.
          if (people.value.length !== 1) throw personalOnly();
          const { refreshedAt, warning } = catalog.status.value;
          if (refreshedAt.kind !== "refreshed") throw discoveryError(warning);
          // agy owns the login. Never forward credentials or process settings to a worker.
          return { auth: {}, env: {}, source: "Local Antigravity CLI" };
        },
      };
    },
  });
  self.contribute(ModelDefinitions, [
    {
      kind: Antigravity.name,
      definition: async (_thing, model, ctx) => {
        const catalog = await ctx.get(Catalog, { account: "local" });
        return ((await catalog.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
      },
    },
  ]);
});
