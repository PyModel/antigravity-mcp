import { defineFacet, type Provider } from "@earendil-works/pi-roam/v1";
import * as ai from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { createProvider } from "../dist/pi-runtime.js";
import { Antigravity } from "./contract.ts";

export default defineFacet((_host, self) => {
  thingHarness(self, Antigravity);
  self.contribute(ModelProviderCode, [
    { kind: Antigravity.name, load: async (): Promise<Provider> => createProvider(ai) },
  ]);
});
