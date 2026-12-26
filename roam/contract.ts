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
    login: "Ask the device owner to sign in with agy, then refresh models.",
    cleanup: (warning: string) => warning,
    unavailable: "Check the local agy installation and sign-in, then refresh models.",
    personal: "Antigravity requires a personal Pi. Another person has access to this Pi.",
    scope:
      "Use only on your personal, single-user Pi. Antigravity completes the full turn with your CLI account and cannot use Pi’s tools.",
  },
});
