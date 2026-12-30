import * as ai from "@earendil-works/pi-ai";
import { createProvider, discoverModels, withSignIn } from "../dist/pi-runtime.js";

import { registerWorkspace } from "./workspace.mjs";
import { registerSession } from "./session.mjs";

// Pi loads every provider before choosing a model. ACP can open the macOS
// Keychain UI, so only start discovery for a provider-specific CLI request.
function requested(args) {
  for (const [i, flag] of args.entries()) {
    if (flag === "--") break;
    const value = args[i + 1]?.toLowerCase();
    if (flag === "--model" && value?.startsWith("antigravity/")) return true;
    if (flag === "--models" && value?.split(",").some((id) => id.trim().startsWith("antigravity/")))
      return true;
    if ((flag === "--provider" || flag === "--list-models") && value === "antigravity") return true;
  }
  return false;
}

export default async function antigravity(pi) {
  if (process.env.PI_AGY_WORKSPACE === "1") registerWorkspace(pi);
  registerSession(pi);
  let models;
  let failure;
  try {
    if (process.env.PI_OFFLINE !== "1" && requested(process.argv.slice(2)))
      models = await discoverModels();
  } catch (error) {
    failure = error.message;
  }
  const provider = withSignIn(createProvider(ai, models));
  pi.registerProvider(provider);
  pi.registerCommand("agy-models", {
    description: "Load Antigravity models into the Pi model picker",
    async handler(_, ctx) {
      if (process.env.PI_OFFLINE === "1") {
        ctx.ui.notify("Model discovery requires an online session.", "warning");
        return;
      }
      const result = await ctx.modelRegistry.refresh({
        providers: [provider.id],
        force: true,
        signal: ctx.signal,
      });
      if (result.aborted) return;
      const error = result.errors.get(provider.id);
      if (error || !provider.getModels().length) {
        ctx.ui.notify(error?.message || "No Antigravity models available.", "warning");
        return;
      }
      ctx.ui.notify("Antigravity models loaded. Choose one with /model.", "info");
    },
  });
  pi.on("session_start", (_, ctx) => {
    if (failure && !provider.getModels().length) ctx.ui.notify(failure, "warning");
  });
  pi.on("cache_warming_decision", (_, ctx) => {
    if (ctx.model?.provider === provider.id) return { action: "stop" };
  });
}
