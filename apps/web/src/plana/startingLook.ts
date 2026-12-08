import { EnvironmentTheme, type ManagedPolicySummary } from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Schema from "effect/Schema";

import planaThemeFile from "../../../../infra/plana/sandbox-image/themes/plana.json?raw";
import { resolvePolicyApiUrl } from "./companyPolicy.logic";

const { organization, settings, clientSettings, ui } = STARTING_ORG_POLICY;
const defaultTheme = settings.defaultTheme.value;

/**
 * What a Plana build shows until an environment connects, such as before sign-in: the policy each
 * new organization starts with, and the theme it locks, which sandboxes publish from the same file.
 * A connected environment's own policy and themes replace it. Null in builds without a policy service.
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
        environmentThemes: [
          Schema.decodeUnknownSync(EnvironmentTheme)({
            id: defaultTheme,
            ...JSON.parse(planaThemeFile),
          }),
        ],
      };
