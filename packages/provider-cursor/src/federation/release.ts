import { ProviderDriverKind } from "@t3tools/contracts";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";

export const grokPluginIdentity = {
  pluginId: "t3/builtin",
  releaseId: "grok-build-v1",
  // The producer declares its own ABI; a newer host share must not relabel an older artifact.
  hostApiVersion: "1",
} as const;

export const grokPluginRelease = (nodeEntry: string, webEntry: string): ProviderPluginRelease => ({
  format: 1,
  ...grokPluginIdentity,
  effectVersion: providerHostCompatibility.effectVersion,
  providers: [
    {
      localId: "cursor",
      driverKind: ProviderDriverKind.make("cursor"),
      driverOrder: 2,
      usageOrder: 6,
    },
  ],
  artifacts: {
    node: { entry: nodeEntry, expose: "./plugin" },
    web: { entry: webEntry, expose: "./plugin" },
  },
});
