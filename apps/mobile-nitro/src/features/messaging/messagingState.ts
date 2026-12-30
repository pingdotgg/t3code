import { useAtomValue } from "@effect/atom-react";
import { createBotDirectory, createBotsEnvironmentAtoms } from "@t3tools/client-runtime/state/bots";
import { createTeamRelayEnvironmentAtoms } from "@t3tools/client-runtime/state/team-relay";
import { cardKeys } from "@t3tools/client-runtime/state/team-relay-people";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import type { TeamRelayPersonCards } from "@t3tools/contracts/teamRelayPeople";

import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { serverEnvironment } from "../../state/server.ts";

export const teamRelayEnvironment = createTeamRelayEnvironmentAtoms(connectionAtomRuntime, {
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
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

export const botDirectoryAtom = createBotDirectory(
  Atom.map(connectedEnvironmentsAtom, (rows) => rows.map((row) => row.environmentId)),
  Atom.map(
    connectedEnvironmentsAtom,
    (rows) => rows.find((row) => row.messaging)?.environmentId ?? null,
  ),
  botsEnvironment,
  teamRelayEnvironment,
);
export const hasBotsAccessAtom = Atom.map(
  botDirectoryAtom,
  (directory) => !directory.groups("").empty,
).pipe(Atom.keepAlive);

/** As on web and apps/mobile: the first connected server with a relay URL carries chat. */
export function useMessagingEnvironmentId(): EnvironmentId | null {
  return useAtomValue(
    connectedEnvironmentsAtom,
    (environments) =>
      environments.find((environment) => environment.messaging)?.environmentId ?? null,
  );
}

const NO_CARDS = Atom.make(AsyncResult.initial<TeamRelayPersonCards, never>(false));

/** TruSphere cards (photos) for these people; none when the server has no TruSphere data. */
export function useTruSphereCards(
  environmentId: EnvironmentId,
  people: ReadonlyArray<TeamRelayChatPerson> | undefined,
) {
  const pubkeys = cardKeys(people ?? []);
  const result = useAtomValue(
    pubkeys.length === 0
      ? NO_CARDS
      : teamRelayEnvironment.personCards({ environmentId, input: { pubkeys } }),
  );
  const cards = AsyncResult.getOrElse(result, () => null);
  return cards?.source === "trusphere" ? cards.cards : undefined;
}
