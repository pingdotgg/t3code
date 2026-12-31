import { RegistryContext } from "@effect/atom-react";
import {
  listPingRows,
  nextPingRow,
  pingActivity,
  type PingLayout,
} from "@t3tools/client-runtime/state/ping-sidebar";
import { pingSidebarRows } from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatOverview,
  TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useContext } from "react";

import { parseConversationKey } from "../teamRelayChat.logic";
import type { SyncedPingMutes, SyncedPingSidebar } from "../usePingSidebar";
import {
  drawnPingSections,
  openConversationKeys,
  revealedSections,
  usePingSidebarStore,
} from "./pingSidebarStore";
import { useClientSettings } from "~/hooks/useSettings";
import { useSplitViewStore } from "~/splitViewStore";
import { teamRelayEnvironment } from "~/state/teamRelay";

/**
 * The next conversation up or down in the list on screen, or in the whole sidebar while no list is
 * (another sidebar shows, or a phone's is closed). What changes with every message is read when a
 * key is pressed, so the page doesn't draw again for it.
 */
export function usePingSidebarWalk({
  environmentId,
  scope,
  layout,
  synced,
  mutes,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: string;
  readonly layout: PingLayout;
  readonly synced: SyncedPingSidebar | null;
  readonly mutes: SyncedPingMutes | null;
}) {
  const registry = useContext(RegistryContext);
  const overrides = useClientSettings((settings) => settings.messagingConversationNotify);
  return (
    overview: TeamRelayChatOverview,
    selected: string | null,
    step: 1 | -1,
    unreadOnly: boolean,
  ): TeamRelayConversation | null => {
    const onScreen = drawnPingSections(scope);
    if (onScreen) return nextPingRow(onScreen, selected, step, unreadOnly)?.conversation ?? null;
    const live = Option.getOrUndefined(
      AsyncResult.value(
        registry.get(
          teamRelayEnvironment.chatLive({
            environmentId,
            input: { conversation: parseConversationKey(selected ?? undefined) },
          }),
        ),
      ),
    );
    const { drafts } = registry.get(pingActivity(scope)).read();
    const sections = listPingRows(
      pingSidebarRows(overview, overrides, selected, live?.pings, mutes?.muted, mutes?.mentions),
      layout,
      {
        query: "",
        only: null,
        selected,
        view: synced
          ? {
              settings: synced.settings,
              now: Date.now(),
              activityKnown: overview.activityKnown === true,
              open: openConversationKeys(useSplitViewStore.getState().columns),
              drafts: new Set(drafts.map(({ key }) => key)),
              revealed: revealedSections(usePingSidebarStore.getState(), scope),
            }
          : undefined,
      },
    );
    return nextPingRow(sections, selected, step, unreadOnly)?.conversation ?? null;
  };
}
