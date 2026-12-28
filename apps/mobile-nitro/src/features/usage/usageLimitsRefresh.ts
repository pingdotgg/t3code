import {
  createUsageLimitsRefreshAtoms,
  environmentIdsKey,
} from "@t3tools/client-runtime/state/usage";

import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";

export { environmentIdsKey };

export const {
  limitsAutoRefreshSetAtom,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
  refreshEnvironmentsLimits,
  refreshProviderInstanceLimits,
} = createUsageLimitsRefreshAtoms({
  server: serverEnvironment,
  presentations: environmentPresentations,
  labelPrefix: "nitro",
});
