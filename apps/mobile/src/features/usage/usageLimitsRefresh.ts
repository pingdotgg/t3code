import { createUsageLimitsRefreshAtoms } from "@t3tools/client-runtime/state/usage";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

export const {
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
  refreshEnvironmentsLimits,
  refreshProviderInstanceLimits,
} = createUsageLimitsRefreshAtoms({
  server: serverEnvironment,
  presentations: environmentPresentations,
  labelPrefix: "mobile",
});
