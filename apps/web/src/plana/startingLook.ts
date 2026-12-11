import type { ManagedPolicySummary } from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import { PLANA_ENVIRONMENT_THEME } from "@t3tools/shared/planaTheme";

import { resolvePolicyApiUrl } from "./policyApiUrl";

const { organization, settings, clientSettings, ui } = STARTING_ORG_POLICY;
const defaultTheme = settings.defaultTheme.value;

/**
 * What a Plana build shows until an environment connects, such as before sign-in: the policy each
 * new organization starts with, and the shared `"plana"` theme. A connected environment's own
 * policy and themes replace it. Null in builds without a policy service.
 */
export const STARTING_LOOK =
  resolvePolicyApiUrl() === null
    ? null
    : {
        policy: {
          organization,
          lockedSettings: [],
          clientSettings,
          ui,
        } satisfies ManagedPolicySummary,
        defaultTheme,
        environmentThemes: [PLANA_ENVIRONMENT_THEME],
      };
