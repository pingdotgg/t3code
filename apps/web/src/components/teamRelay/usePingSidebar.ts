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
  mutedChange,
  readPingMutes,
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
import type { unreadOf } from "./teamRelayChat.logic";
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

/** The conversations the person muted, on every computer of theirs. */
export interface SyncedPingMutes {
  readonly entries: PingStateEntries<"sidebar">;
  /** Conversation key → muted or not, where they said so. */
  readonly muted: ReadonlyMap<string, boolean>;
  /** A mention in a muted conversation still counts: what the `notifications` flag adds. */
  readonly mentions: boolean;
  readonly set: (key: string, muted: boolean) => void;
}

function useUpdatePingSidebar(environmentId: EnvironmentId) {
  const gt = useGT();
  const save = useAtomCommand(teamRelayEnvironment.updatePingState, {
    label: "Ping sidebar",
    reportFailure: false,
  });
  return (changes: PingSidebarChanges) => {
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
}

/**
 * What a conversation adds to an unread count outside the list, by the list's own rule. While
 * neither flag is on, mutes change nothing there, as before.
 */
export function usePingMutedCount(environmentId: EnvironmentId | null) {
  const configs = useServerConfigs();
  const config = environmentId === null ? undefined : configs.get(environmentId);
  const mentions = isPingFeatureOn(config, "notifications");
  const on = mentions || isPingFeatureOn(config, "sidebar");
  const entries = useAtomValue(
    environmentId && on ? teamRelayEnvironment.pingDocument(environmentId, "sidebar") : NOT_SYNCED,
  );
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const muted = entries && readPingMutes(entries);
  return (key: string, unread: ReturnType<typeof unreadOf>): ReturnType<typeof unreadOf> => {
    if (!on || !(muted?.get(key) ?? overrides[key] === "nothing")) return unread;
    const count = mentions ? unread.mentions : 0;
    return { count, mentions: count, dot: false };
  };
}

const NO_MUTE = Atom.make((): { readonly value: { readonly muted: boolean } } | null => null);

/**
 * One conversation's mute for its bell, while the `notifications` flag is on. Without
 * `onMutedChange` the bell is this device's own, as it was.
 */
export function usePingMute(environmentId: EnvironmentId, key: string) {
  const on = isPingFeatureOn(useServerConfigs().get(environmentId), "notifications");
  const muted = useAtomValue(
    on ? teamRelayEnvironment.pingEntry(environmentId, "sidebar", `mute:${key}`) : NO_MUTE,
  )?.value.muted;
  const update = useUpdatePingSidebar(environmentId);
  return on
    ? { muted, onMutedChange: (next: boolean) => update(mutedChange(key, next)) }
    : undefined;
}

/**
 * The person's sections and what is in them: synced while the `sidebar` flag is on, else this
 * device's own. `synced` is null with the flag off, and until the document is here. `mutes` come
 * from the same document, for the `notifications` flag too.
 */
export function usePingSidebar(environmentId: EnvironmentId, scope: string) {
  const gt = useGT();
  const config = useServerConfigs().get(environmentId);
  const on = isPingFeatureOn(config, "sidebar");
  const mentions = isPingFeatureOn(config, "notifications");
  const [device, setDevice] = usePingLayout(scope);
  const entries = useAtomValue(
    on || mentions ? teamRelayEnvironment.pingDocument(environmentId, "sidebar") : NOT_SYNCED,
  );
  const update = useUpdatePingSidebar(environmentId);
  const sidebar = on && entries ? readPingSidebar(entries) : null;
  const mutes: SyncedPingMutes | null = entries && {
    entries,
    muted: readPingMutes(entries),
    mentions,
    set: (key, muted) => update(mutedChange(key, muted)),
  };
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
  return { on, layout, change, synced, mutes };
}

/** Scopes whose import is on its way. */
const importing = new Set<string>();

/**
 * Brings the sections, stars and mutes this device had before syncing, once; only the mutes while
 * just the `notifications` flag is on. The device's copy stays, so turning the flag off shows it
 * as it was. `conversations` are the ones of this org: mutes are kept for every org this app was
 * ever in.
 */
export function usePingSidebarImport(
  environmentId: EnvironmentId,
  scope: string,
  on: boolean,
  mutes: SyncedPingMutes | null,
  conversations: ReadonlyArray<string>,
) {
  const gt = useGT();
  const [device] = usePingLayout(scope);
  const [imported, setImported] = useLocalStorage(
    (on ? "ping-sidebar-imported:" : "ping-mutes-imported:") + scope,
    false,
    Schema.Boolean,
  );
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  const sync = useAtomValue(mutes ? teamRelayEnvironment.pingSyncStatus(environmentId) : NO_SYNC);
  const save = useAtomCommand(teamRelayEnvironment.updatePingState, {
    label: "Ping sidebar",
    reportFailure: false,
  });
  const entries = mutes?.entries;
  // Offline there is nothing to save it with; it goes ahead once syncing is back.
  const ready = !imported && (sync === "syncing" || sync === "unsupported");
  const run = useEffectEvent(async (current: PingStateEntries<"sidebar">) => {
    if (importing.has(scope)) return;
    const mutedHere = conversations.filter((key) => overrides[key] === "nothing");
    const changes = on
      ? importChanges(current, device, mutedHere)
      : mutedHere.flatMap((key) => mutedChange(key, true));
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
      title: on
        ? gt`Couldn't bring over this device's sections`
        : gt`Couldn't bring over this device's muted conversations`,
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
