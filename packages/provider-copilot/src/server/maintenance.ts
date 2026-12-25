import { makePackageManagedProviderMaintenanceResolver } from "@t2code/provider-core/server/maintenanceResolver";

import { COPILOT_PROVIDER } from "./sdk.ts";

export const CopilotMaintenanceResolver = makePackageManagedProviderMaintenanceResolver({
  provider: COPILOT_PROVIDER,
  npmPackageName: "@github/copilot",
  mise: { tool: "copilot" },
  nativeUpdate: { args: ["update"] },
});
