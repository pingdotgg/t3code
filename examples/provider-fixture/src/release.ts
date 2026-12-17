import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { fixtureDriverKind, fixtureIdentity, fixtureLocalId } from "./identity.ts";

export function fixtureRelease(nodeEntry: string, webEntry: string): ProviderPluginRelease {
  return {
    format: 1,
    ...fixtureIdentity,
    effectVersion: effectPackageJson.version,
    providers: [{ localId: fixtureLocalId, driverKind: fixtureDriverKind, driverOrder: 100 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./provider" },
      web: { entry: webEntry, expose: "./provider" },
    },
  };
}
