import { useAtomValue } from "@effect/atom-react";
import {
  matchSharedThreadRows,
  sharedThreadRows,
  type SharedThreadRow,
} from "@t3tools/client-runtime/state/team-relay-shared-threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { useTheme } from "../../ui/theme.ts";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "../messaging/messagingState.ts";

const NO_OVERVIEW = Atom.make(AsyncResult.initial<TeamRelayChatOverview, never>());

/** Threads other people shared that `query` keeps. Filters name projects, which these have none of. */
export function useSharedThreadList(input: { readonly query: string; readonly filtered: boolean }) {
  const environmentId = useMessagingEnvironmentId();
  const { query, filtered } = input;
  const overview = AsyncResult.getOrElse(
    useAtomValue(
      environmentId === null || filtered
        ? NO_OVERVIEW
        : teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
    ),
    () => null,
  );
  return useMemo(
    () => ({
      environmentId,
      rows: overview === null ? [] : matchSharedThreadRows(sharedThreadRows(overview), query),
    }),
    [environmentId, overview, query],
  );
}

export interface SharedThreadListRowData {
  readonly row: SharedThreadRow;
  readonly environmentId: EnvironmentId;
  readonly sidebarPane: boolean;
}

export const sharedThreadRowsEqual = (
  left: SharedThreadListRowData,
  right: SharedThreadListRowData,
) =>
  left.environmentId === right.environmentId &&
  left.sidebarPane === right.sidebarPane &&
  left.row.key === right.row.key &&
  left.row.title === right.row.title &&
  left.row.sharedBy === right.row.sharedBy &&
  left.row.unread === right.row.unread &&
  left.row.lastActivityAt === right.row.lastActivityAt;

export function SharedThreadListRow(props: SharedThreadListRowData) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { row, environmentId } = props;
  const muted = props.sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const inset = props.sidebarPane ? 18.5 : 20;
  return (
    <Pressable
      onPress={() =>
        selectSplitDetail<DetailRoutes, "MessagingConversation">(
          navigation,
          splitRole,
          "MessagingConversation",
          { environmentId, conversationKey: row.key },
        )
      }
      layout={{
        minHeight: 56,
        justifyContent: "center",
        gap: 2,
        paddingTop: 8,
        paddingBottom: 8,
        paddingLeft: inset,
        paddingRight: inset,
      }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={16}
          fontWeight={row.unread ? "bold" : "medium"}
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {row.title}
        </Text>
        {row.unread ? (
          <View
            layout={{ width: 8, height: 8 }}
            style={{ background: theme.primary, cornerRadius: 4 }}
          />
        ) : null}
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text fontSize={14} color={muted} numberOfLines={1} layout={{ flex: 1 }}>
          {row.sharedBy === null
            ? m(msg("Shared by you"))
            : m(msg`Shared by ${{ name: row.sharedBy }}`)}
        </Text>
        {row.lastActivityAt > 0 ? (
          <RelativeTimeText
            fontSize={12}
            color={muted}
            timestamp={new Date(row.lastActivityAt * 1000).toISOString()}
          />
        ) : null}
      </View>
    </Pressable>
  );
}
