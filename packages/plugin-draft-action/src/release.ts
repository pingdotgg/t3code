import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { draftActionIdentity } from "./identity.ts";

export function draftActionRelease(
  entry = "/federation/draft-action/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...draftActionIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      { localId: "insert", kind: "toolbar", order: 10 },
      { localId: "validate", kind: "composer.intent.validate", order: 10, required: true },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
