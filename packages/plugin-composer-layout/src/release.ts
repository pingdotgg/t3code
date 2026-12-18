import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { composerLayoutIdentity } from "./identity.ts";

export function composerLayoutRelease(
  entry = "/federation/composer-layout/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...composerLayoutIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      { localId: "frame", kind: "decorator", order: 10 },
      {
        localId: "compact",
        kind: "replacement",
        order: 0,
        slots: ["controls", "toolbar"],
      },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
