import {
  matchSharedThreadRows,
  sharedThreadRows,
  type SharedThreadRow,
} from "@t3tools/client-runtime/state/team-relay-shared-threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "../messaging/messagingState";
import { ThreadListSharedShelfHeader } from "../threads/thread-list-items";
import { useThreadListShelfPreferences } from "../threads/use-thread-list-shelf-preferences";

export interface SharedThreadList {
  readonly environmentId: EnvironmentId | null;
  readonly rows: ReadonlyArray<SharedThreadRow>;
}

const NONE: ReadonlyArray<SharedThreadRow> = [];

/** Threads other people shared that `query` keeps. Filters name projects, which these have none of. */
export function useSharedThreadList(input: {
  readonly query: string;
  readonly filtered: boolean;
}): SharedThreadList {
  const environmentId = useMessagingEnvironmentId();
  const overview = useEnvironmentQuery(
    environmentId === null || input.filtered
      ? null
      : teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
  );
  return {
    environmentId,
    rows:
      overview.data === null
        ? NONE
        : matchSharedThreadRows(sharedThreadRows(overview.data), input.query),
  };
}

/** The Threads list's Shared threads section. Folded, it keeps the unread ones. */
export function SharedThreadsSection(props: {
  readonly list: SharedThreadList;
  readonly searching: boolean;
  readonly pane: "screen" | "sidebar";
}) {
  const navigation = useNavigation();
  const { sharedShelfExpanded, toggleSharedShelf } = useThreadListShelfPreferences();
  const { environmentId, rows } = props.list;
  if (environmentId === null || rows.length === 0) return null;
  const open = props.searching || sharedShelfExpanded;
  return (
    <View className="pb-2">
      <ThreadListSharedShelfHeader
        count={rows.length}
        disabled={props.searching}
        expanded={open}
        onToggle={toggleSharedShelf}
        pane={props.pane}
      />
      {(open ? rows : rows.filter((row) => row.unread)).map((row) => (
        <SharedThreadListRow
          key={row.key}
          row={row}
          pane={props.pane}
          onOpen={() =>
            navigation.navigate("MessagingConversation", {
              environmentId,
              conversationKey: row.key,
            })
          }
        />
      ))}
    </View>
  );
}

function SharedThreadListRow(props: {
  readonly row: SharedThreadRow;
  readonly pane: "screen" | "sidebar";
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { row } = props;
  const sidebar = props.pane === "sidebar";
  const mutedText = sidebar ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const sharedBy =
    row.sharedBy === null ? gt`Shared by you` : gt`Shared by ${{ name: row.sharedBy }}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        row.unread ? `${row.title}, ${sharedBy}, ${gt`Unread`}` : `${row.title}, ${sharedBy}`
      }
      onPress={props.onOpen}
      className={cn(
        "min-h-14 justify-center gap-0.5 py-2 active:bg-row-hover",
        sidebar ? "rounded-xl px-3" : "px-5",
      )}
    >
      <View className="flex-row items-center gap-2">
        <Text
          numberOfLines={1}
          className={cn(
            "min-w-0 flex-1 text-base",
            sidebar ? "text-drawer-foreground" : "text-foreground",
            row.unread ? "font-t3-bold" : "font-t3-medium",
          )}
        >
          {row.title}
        </Text>
        {row.unread ? <View className="size-2 rounded-full bg-primary" /> : null}
      </View>
      <View className="flex-row items-center gap-2">
        <Text numberOfLines={1} className={cn("min-w-0 flex-1 text-sm", mutedText)}>
          {sharedBy}
        </Text>
        {row.lastActivityAt > 0 ? (
          <Text className={cn("text-xs tabular-nums", mutedText)}>
            <RelativeTime timestamp={new Date(row.lastActivityAt * 1000).toISOString()} />
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}
