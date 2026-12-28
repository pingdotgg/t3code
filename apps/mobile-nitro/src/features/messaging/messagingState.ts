import { useAtomValue } from "@effect/atom-react";
import { createBotsEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { createTeamRelayEnvironmentAtoms } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { environmentPresentations } from "../../state/environments.ts";

export const teamRelayEnvironment = createTeamRelayEnvironmentAtoms(connectionAtomRuntime);
export const botsEnvironment = createBotsEnvironmentAtoms(connectionAtomRuntime);

/** Connected environments, in catalog order, with whether their server has a relay URL. */
export const connectedEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom).entries()].flatMap(
    ([environmentId, presentation]) =>
      presentation.connection.phase === "connected"
        ? [
            {
              environmentId,
              label: presentation.entry.target.label,
              messaging: (presentation.serverConfig?.settings.teamRelayUrl?.trim() ?? "") !== "",
            },
          ]
        : [],
  ),
).pipe(Atom.withLabel("nitro:messaging-connected-environments"));

/** As on web and apps/mobile: the first connected server with a relay URL carries chat. */
export function useMessagingEnvironmentId(): EnvironmentId | null {
  return useAtomValue(
    connectedEnvironmentsAtom,
    (environments) =>
      environments.find((environment) => environment.messaging)?.environmentId ?? null,
  );
}
