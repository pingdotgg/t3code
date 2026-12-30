import { useAtomValue } from "@effect/atom-react";
import {
  createTeamRelayEnvironmentAtoms,
  teamRelayFailure,
} from "@t3tools/client-runtime/state/team-relay";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { cardKeys } from "@t3tools/client-runtime/state/team-relay-people";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { connectedEnvironmentIdsAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";

export const teamRelayEnvironment = createTeamRelayEnvironmentAtoms(connectionAtomRuntime, {
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

/**
 * The environment whose server talks to the relay for this phone: the first connected one with
 * a relay URL, as on web. Chat goes through that server's own key.
 */
export const messagingEnvironmentIdAtom = Atom.make<EnvironmentId | null>((get) => {
  const connectedIds = get(connectedEnvironmentIdsAtom);
  const configs = get(environmentServerConfigsAtom);
  for (const environmentId of connectedIds) {
    if ((configs.get(environmentId)?.settings.teamRelayUrl?.trim() ?? "") !== "") {
      return environmentId;
    }
  }
  return null;
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:messaging-environment-id"));

/** True when at least one connected machine has Messaging configured. */
export const hasMessagingAccessAtom = Atom.map(
  messagingEnvironmentIdAtom,
  (environmentId) => environmentId !== null,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:has-messaging-access"));

export function useMessagingEnvironmentId(): EnvironmentId | null {
  return useAtomValue(messagingEnvironmentIdAtom);
}

export function useHasMessagingAccess(): boolean {
  return useAtomValue(hasMessagingAccessAtom);
}

/** The relay's own words for a failed command, or `fallback`. */
export function chatFailure(result: AtomCommandResult<unknown, unknown>, fallback: string) {
  return result._tag === "Failure"
    ? (teamRelayFailure(squashAtomCommandFailure(result)) ?? fallback)
    : null;
}

/** TruSphere cards (photos) for these people; none when the server has no TruSphere data. */
export function useTruSphereCards(
  environmentId: EnvironmentId,
  people: ReadonlyArray<TeamRelayChatPerson> | undefined,
) {
  const pubkeys = cardKeys(people ?? []);
  const cards = useEnvironmentQuery(
    pubkeys.length === 0
      ? null
      : teamRelayEnvironment.personCards({ environmentId, input: { pubkeys } }),
  );
  return cards.data?.source === "trusphere" ? cards.data.cards : undefined;
}
