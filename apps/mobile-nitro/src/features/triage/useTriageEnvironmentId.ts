import { useAtomValue } from "@effect/atom-react";
import {
  createTriageEnvironmentIdsAtom,
  pickTriageEnvironment,
} from "@t3tools/client-runtime/state/triage-target";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { serverEnvironment } from "../../state/server.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentServerConfigsAtom,
} from "../../state/threadList.ts";

const triageEnvironmentIdsAtom = createTriageEnvironmentIdsAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  permissionAtom: (environmentId) => serverEnvironment.prepareTriage.permissionAtom(environmentId),
});

/** The machine triage would start on, or null when none can. */
export function useTriageEnvironmentId(onScreen: EnvironmentId | null): EnvironmentId | null {
  const canTriage = useAtomValue(triageEnvironmentIdsAtom);
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const environmentId = pickTriageEnvironment({
    onScreen,
    connected,
    canTriage: (id) => canTriage.includes(id),
  });
  return environmentId !== null && canTriage.includes(environmentId) ? environmentId : null;
}
