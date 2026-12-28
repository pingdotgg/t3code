import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { environmentPresentations } from "~/state/presentation";
import { teamRelayEnvironment } from "~/state/teamRelay";

/**
 * The environment whose server talks to the Team Relay for this client: the first connected one
 * with a relay URL. Chat and sharing go through that server's own key.
 */
export const teamRelayChatEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (
      presentation.connection.phase === "connected" &&
      (presentation.serverConfig?.settings.teamRelayUrl?.trim() ?? "") !== ""
    )
      return environmentId;
  }
  return null;
}).pipe(Atom.withLabel("team-relay:chat-environment-id"));

export function useTeamRelayChatEnvironmentId(): EnvironmentId | null {
  return useAtomValue(teamRelayChatEnvironmentIdAtom);
}

/** Whether a thread on this environment can be shared on the Team Relay by this client. */
export const canShareOnTeamRelayAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const settings = get(environmentPresentations.serverConfigsAtom).get(environmentId)?.settings;
    return (
      (settings?.teamRelayUrl?.trim() ?? "") !== "" &&
      get(teamRelayEnvironment.threadShareAction.permissionAtom(environmentId))
    );
  }).pipe(Atom.withLabel(`team-relay:can-share:${environmentId}`)),
);
