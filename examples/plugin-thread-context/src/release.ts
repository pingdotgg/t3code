import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { threadContextIdentity, threadContextStateV1Identity } from "./identity.ts";
import { threadContextStateDeclaration, threadContextStateV1Declaration } from "./stateMetadata.ts";

export function threadContextRelease(
  nodeEntry: string,
  webEntry = "/federation/thread-context/mf-manifest.json",
): FeaturePluginRelease {
  return {
    format: 2,
    ...threadContextIdentity,
    ...featureHostCompatibility,
    state: threadContextStateDeclaration,
    operations: [{ localId: "thread-context", version: "1", scope: "thread", access: "read" }],
    contributions: [{ localId: "context", kind: "toolbar", order: 40 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature" },
      web: { entry: webEntry, expose: "./ui" },
    },
  };
}

export function threadContextStateV1Release(
  nodeEntry: string,
  webEntry = "/federation/thread-context/mf-manifest.json",
): FeaturePluginRelease {
  const current = threadContextRelease(nodeEntry, webEntry);
  return {
    ...current,
    ...threadContextStateV1Identity,
    format: 2,
    state: threadContextStateV1Declaration,
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature-state-v1" },
      web: { entry: webEntry, expose: "./ui-state-v1" },
    },
  };
}
