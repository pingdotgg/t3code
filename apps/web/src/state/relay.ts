import { createRelayEnvironmentDiscoveryAtoms } from "@t3tools/client-runtime/state/relay";
import { createSandboxEnsureAtoms } from "@t3tools/client-runtime/state/sandbox-ensure";

import { connectionAtomRuntime } from "../connection/runtime";

export const relayEnvironmentDiscovery: ReturnType<typeof createRelayEnvironmentDiscoveryAtoms> =
  createRelayEnvironmentDiscoveryAtoms(connectionAtomRuntime);

export const sandboxEnsure: ReturnType<typeof createSandboxEnsureAtoms> =
  createSandboxEnsureAtoms(connectionAtomRuntime);
