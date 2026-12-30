import * as ai from "@earendil-works/pi-ai";
import { createProvider, discoverModels, withSignIn } from "../dist/pi-runtime.js";

import { registerWorkspace } from "./workspace.mjs";
import { registerSession } from "./session.mjs";

export default async function antigravity(pi) {
  if (process.env.PI_AGY_WORKSPACE === "1") registerWorkspace(pi);
  registerSession(pi);
  let models;
  let failure;
  try {
    if (process.env.PI_OFFLINE !== "1") models = await discoverModels();
  } catch (error) {
    failure = error.message;
  }
  const provider = withSignIn(createProvider(ai, models));
  pi.registerProvider(provider);
  pi.on("session_start", (_, ctx) => {
    if (failure && !provider.getModels().length) ctx.ui.notify(failure, "warning");
  });
  pi.on("cache_warming_decision", (_, ctx) => {
    if (ctx.model?.provider === provider.id) return { action: "stop" };
  });
}
