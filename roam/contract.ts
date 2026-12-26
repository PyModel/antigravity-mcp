import { admin, obj } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { antigravity } from "./plugin.ts";

export const Antigravity = antigravity.thing("models", {
  implements: ModelProvider,
  version: 2,
  make: { atLeast: admin, for: "people" },
  ticks: {},
  input: obj({}),
});

export const messages = antigravity.messages({
  en: {
    title: "Antigravity",
    ownerOnly: "Only a Pi owner can add the local Antigravity account.",
    login: "On the Pi host, run `npx -y @pymodel/antigravity-mcp pi-login`, then refresh models.",
    cleanup: (warning: string) => warning,
    unavailable:
      "Check the local agy installation. To sign in, run `npx -y @pymodel/antigravity-mcp pi-login` on the Pi host. Then refresh models.",
    personal: "Antigravity requires a personal Pi. Another person has access to this Pi.",
    scope:
      "Use only on your personal, single-user Pi. Antigravity completes the full turn with your CLI account and cannot use Pi’s tools.",
  },
});
