import { type addUsageSourceTo } from "@t3tools/client-runtime/usage-sources";

import { saveEnvironmentSettings } from "./useSettingsWriter";

export const updateUsageSources: Parameters<typeof addUsageSourceTo>[3] = (environmentId, patch) =>
  saveEnvironmentSettings(environmentId, patch);
