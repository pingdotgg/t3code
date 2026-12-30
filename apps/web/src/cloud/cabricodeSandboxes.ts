import { createSandboxAtoms } from "@t3tools/client-runtime/state/cabricodeSandboxes";

import { cloudHttpAtomRuntime, cloudRelayUrl } from "./cabricodeAccount";

export const cabricodeSandboxes = createSandboxAtoms(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: cloudRelayUrl,
});
