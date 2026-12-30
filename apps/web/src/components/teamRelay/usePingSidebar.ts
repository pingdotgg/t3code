import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import {
  EMPTY_LAYOUT,
  PingLayout,
  type PingSidebarSettings,
} from "@t3tools/client-runtime/state/ping-sidebar";
import {
  importChanges,
  layoutChanges,
  readPingSidebar,
  type PingSidebarChanges,
} from "@t3tools/client-runtime/state/ping-sidebar-document";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isTeamRelayError, teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  EMPTY_MESSAGING_PREFS,
  SavedMessagingItem,
  toggleSavedMessage,
} from "@t3tools/client-runtime/state/team-relay-messaging-actions";
import { cardKeys } from "@t3tools/client-runtime/state/team-relay-people";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingStateEntries, PingSyncStatus } from "@t3tools/contracts/pingState";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent } from "react";

import { toastManager } from "../ui/toast";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useClientSettings } from "~/hooks/useSettings";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { useLaterMessages } from "./ping/PingLaterSync";

const savedSchema = Schema.Array(SavedMessagingItem);

export function useSavedMessages(scope: string, environmentId: EnvironmentId) {
  const relay = useLaterMessages(environmentId);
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
  return {
    local: saved,
    saved: relay.later ? relay.synced : saved,
    toggleSaved: relay.later ? relay.toggle : toggleSaved,
    remind: relay.remind,
    dialog: relay.dialog,
  };
}

const usePingLayout = (scope: string) =>
  useLocalStorage("ping-sections:" + scope, EMPTY_LAYOUT, PingLayout);

/** Nothing to read while the flag is off: reading the document would subscribe to it. */
const NOT_SYNCED = Atom.make((): PingStateEntries<"sidebar"> | null => null);

const NO_SYNC = Atom.make((): PingSyncStatus | null => null);

/** The sidebar as it follows the person between their computers. */
export interface SyncedPingSidebar {
  readonly entries: PingStateEntries<"sidebar">;
  readonly settings: PingSidebarSettings;
  readonly update: (changes: PingSidebarChanges) => void;
}

/**
 * The person's sections and what is in them: synced while the `sidebar` flag is on, else this
 * device's own. `synced` is null with the flag off, and until the document is here.
 */
export function usePingSidebar(environmentId: EnvironmentId, scope: string) {
  const gt = useGT();
  const on = isPingFeatureOn(useServerConfigs().get(environmentId), "sidebar");
  const [device, setDevice] = usePingLayout(scope);
  const entries = useAtomValue(
    on ? teamRelayEnvironment.pingDocument(environmentId, "sidebar") : NOT_SYNCED,
  );
  const save = useAtomCommand(teamRelayEnvironment.updatePingState, {
    label: "Ping sidebar",
    reportFailure: false,
  });
  const update = (changes: PingSidebarChanges) => {
    if (changes.length === 0) return;
    void save({ environmentId, input: { doc: "sidebar", changes } }).then((result) => {
      if (result._tag !== "Success")
        toastManager.add({
          type: "error",
          title: gt`Couldn't save your sidebar`,
          description: teamRelayFailure(squashAtomCommandFailure(result)) ?? undefined,
        });
    });
  };
  const sidebar = entries ? readPingSidebar(entries) : null;
  const layout = sidebar?.layout ?? device;
  const synced: SyncedPingSidebar | null =
    entries && sidebar ? { entries, settings: sidebar.settings, update } : null;
  const change = (next: PingLayout) => {
    if (synced) update(layoutChanges(synced.entries, layout, next));
    else if (on)
      toastManager.add({
        type: "info",
        title: gt`Ping is still loading your sidebar. Try again in a moment.`,
      });
    else setDevice(next);
  };
  return { on, layout, change, synced };
}

/** Scopes whose import is on its way. */
const importing = new Set<string>();

/**
 * Brings the sections, stars and mutes this device had before syncing, once. The device's copy
 * stays, so turning the flag off shows it as it was. `conversations` are the ones listed here:
 * mutes are kept for every org this app was ever in.
 */
export function usePingSidebarImport(
  environmentId: EnvironmentId,
  scope: string,
  synced: SyncedPingSidebar | null,
  conversations: ReadonlyArray<string>,
) {
  const gt = useGT();
  const [device] = usePingLayout(scope);
  const [imported, setImported] = useLocalStorage(
    "ping-sidebar-imported:" + scope,
    false,
    Schema.Boolean,
  );
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const sync = useAtomValue(synced ? teamRelayEnvironment.pingSyncStatus(environmentId) : NO_SYNC);
  const save = useAtomCommand(teamRelayEnvironment.updatePingState, {
    label: "Ping sidebar",
    reportFailure: false,
  });
  const entries = synced?.entries;
  // Offline there is nothing to save it with; it goes ahead once syncing is back.
  const ready = !imported && (sync === "syncing" || sync === "unsupported");
  const run = useEffectEvent(async (current: PingStateEntries<"sidebar">) => {
    if (importing.has(scope)) return;
    const changes = importChanges(
      current,
      device,
      conversations.filter((key) => overrides[key] === "nothing"),
    );
    if (changes.length === 0) {
      setImported(true);
      return;
    }
    importing.add(scope);
    const result = await save({ environmentId, input: { doc: "sidebar", changes, import: true } });
    importing.delete(scope);
    if (result._tag === "Success") {
      setImported(true);
      return;
    }
    const error = squashAtomCommandFailure(result);
    // The relay went away just now; its return brings this back.
    if (isTeamRelayError(error) && error.reason === "unreachable") return;
    toastManager.add({
      type: "error",
      title: gt`Couldn't bring over this device's sections`,
      description: teamRelayFailure(error) ?? undefined,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the first synced document to arrive takes in what this device kept in local storage
  useEffect(() => {
    if (ready && entries) void run(entries);
  }, [ready, entries]);
}

export function usePingCards(environmentId: EnvironmentId, overview: TeamRelayChatOverview) {
  const pubkeys = cardKeys(overview.people);
  return useEnvironmentQuery(
    pubkeys.length === 0
      ? null
      : teamRelayEnvironment.personCards({ environmentId, input: { pubkeys } }),
  );
}
