import type { ClientSettingsPatch } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { storedString } from "../../lib/storage.ts";

// apps/web's key: the grouping the Project grouping switch turns back on, shared by both apps.
const lastEnabledGrouping = storedString(
  "t3code:last-enabled-project-grouping-mode",
  Schema.Literals(["repository", "repository_path"]),
);

/** apps/web's readLastEnabledProjectGroupingMode. */
export const lastEnabledGroupingMode = () => lastEnabledGrouping.readOr("repository");

/**
 * apps/web's rememberEnabledProjectGroupingMode, which it runs as the switch turns grouping off:
 * this app remembers each enabled grouping as it is set, which is the one in force at that time.
 */
export const rememberEnabledGrouping = (patch: ClientSettingsPatch) => {
  const mode = patch.sidebarProjectGroupingMode;
  return mode === "repository" || mode === "repository_path"
    ? [lastEnabledGrouping.save(mode)]
    : [];
};
