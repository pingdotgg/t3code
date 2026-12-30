import { EMPTY_LAYOUT, PingLayout } from "@t3tools/client-runtime/state/ping-sidebar";
import {
  EMPTY_MESSAGING_PREFS,
  SavedMessagingItem,
  toggleSavedMessage,
} from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { cardKeys } from "@t3tools/client-runtime/state/team-relay-people";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";

const savedSchema = Schema.Array(SavedMessagingItem);

export function useSavedMessages(scope: string) {
  const [saved, setSaved] = useLocalStorage(
    "ping-saved:" + scope,
    EMPTY_MESSAGING_PREFS.savedMessages,
    savedSchema,
  );
  const toggleSaved = (entry: SavedMessagingItem) =>
    setSaved(
      (savedMessages) =>
        toggleSavedMessage({ ...EMPTY_MESSAGING_PREFS, savedMessages }, entry).prefs.savedMessages,
    );
  return { saved, toggleSaved };
}

export function usePingLayout(scope: string) {
  return useLocalStorage("ping-sections:" + scope, EMPTY_LAYOUT, PingLayout);
}

export function usePingCards(environmentId: EnvironmentId, overview: TeamRelayChatOverview) {
  const pubkeys = cardKeys(overview.people);
  return useEnvironmentQuery(
    pubkeys.length === 0
      ? null
      : teamRelayEnvironment.personCards({ environmentId, input: { pubkeys } }),
  );
}
