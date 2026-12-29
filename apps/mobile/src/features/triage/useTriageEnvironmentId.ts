import { useAtomValue } from "@effect/atom-react";
import { pickTriageEnvironment } from "@t3tools/client-runtime/state/triage-target";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectedEnvironmentIdsAtom, environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";

/** The machine triage would start on, or null when none can. */
export function useTriageEnvironmentId(onScreen: EnvironmentId | null): EnvironmentId | null {
  // Without providers, so a provider status push does not re-render the caller.
  const serverConfigs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const supportsTriage = (environmentId: EnvironmentId) =>
    serverConfigs.get(environmentId)?.environment.capabilities.triage === true;
  const environmentId = pickTriageEnvironment({ onScreen, connected, supportsTriage });
  const permitted = useAtomValue(serverEnvironment.prepareTriage.permissionAtom(environmentId));
  return environmentId !== null && permitted && supportsTriage(environmentId)
    ? environmentId
    : null;
}
