import type { HelpTopic } from "@t3tools/client-runtime/help";
import { useAtomValue } from "@effect/atom-react";
import {
  createHelpEnvironmentIdsAtom,
  pickHelpEnvironment,
} from "@t3tools/client-runtime/state/triage-target";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { serverEnvironment } from "../../state/server.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentServerConfigsAtom,
} from "../../state/threadList.ts";

// Both actions require the orchestration operate scope.
const helpEnvironmentIdsAtom = createHelpEnvironmentIdsAtom({
  serverConfigsAtom: environmentServerConfigsAtom,
  permissionAtom: (environmentId) => serverEnvironment.prepareTriage.permissionAtom(environmentId),
});

/** The machine the help thread would start on, or null when none can. */
export function useHelpEnvironmentId(
  onScreen: EnvironmentId | null,
  topic: HelpTopic,
): EnvironmentId | null {
  const eligible = useAtomValue(helpEnvironmentIdsAtom(topic));
  const connected = useAtomValue(connectedEnvironmentIdsAtom);
  const environmentId = pickHelpEnvironment({
    onScreen,
    connected,
    eligible: (id) => eligible.includes(id),
  });
  return environmentId !== null &&
    connected.includes(environmentId) &&
    eligible.includes(environmentId)
    ? environmentId
    : null;
}
