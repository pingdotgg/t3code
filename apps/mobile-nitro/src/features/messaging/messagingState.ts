import { useAtomValue } from "@effect/atom-react";
import { createBotsEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { createTeamRelayEnvironmentAtoms } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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

/** True when at least one connected machine has Messaging configured. */
export const hasMessagingAccessAtom = Atom.map(connectedEnvironmentsAtom, (environments) =>
  environments.some((environment) => environment.messaging),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:has-messaging-access"));

/** True when at least one connected machine exposes personal or team bots this user can use. */
export const hasBotsAccessAtom = Atom.make<boolean>((get) => {
  for (const environment of get(connectedEnvironmentsAtom)) {
    const result = get(
      botsEnvironment.list({ environmentId: environment.environmentId, input: {} }),
    );
    if (AsyncResult.isSuccess(result) && result.value.bots.length > 0) return true;
  }
  return false;
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:has-bots-access"));

/** As on web and apps/mobile: the first connected server with a relay URL carries chat. */
export function useMessagingEnvironmentId(): EnvironmentId | null {
  return useAtomValue(
    connectedEnvironmentsAtom,
    (environments) =>
      environments.find((environment) => environment.messaging)?.environmentId ?? null,
  );
}
