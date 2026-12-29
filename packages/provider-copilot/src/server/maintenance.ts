import { makePackageManagedProviderMaintenanceResolver } from "@t3tools/provider-core/server/maintenanceResolver";

import { COPILOT_PROVIDER, COPILOT_UPDATE_ARGS } from "./sdk.ts";

export const CopilotMaintenanceResolver = makePackageManagedProviderMaintenanceResolver({
  provider: COPILOT_PROVIDER,
  npmPackageName: "@github/copilot",
  mise: { tool: "copilot" },
  nativeUpdate: { args: COPILOT_UPDATE_ARGS },
});
