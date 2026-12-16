import {
  partitionBotRouterInboxItems,
  reconcileBotRouterOverviewWithShells,
} from "@t3tools/client-runtime/bot-inbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** Pending-decision summary for the compact one-line queue banner. */
export function useBotQueueSummary(
  environmentId: EnvironmentId | null,
  enabled: boolean,
): { readonly count: number; readonly firstTitle: string | null } {
  const querying = enabled && environmentId !== null;
  const threadShells = useQuietThreadShells(querying);
  const overviewQuery = useEnvironmentQuery(
    querying && environmentId !== null
      ? serverEnvironment.botRouterOverview({ environmentId, input: {} })
      : null,
  );
  const overview = useMemo(
    () =>
      environmentId === null
        ? overviewQuery.data
        : reconcileBotRouterOverviewWithShells(overviewQuery.data, environmentId, threadShells),
    [environmentId, overviewQuery.data, threadShells],
  );
  const buckets = useMemo(
    () => partitionBotRouterInboxItems(overview?.inboxItems ?? []),
    [overview],
  );
  return {
    count: buckets.needsYou.length,
    firstTitle: buckets.needsYou[0]?.targetTitle ?? null,
  };
}

/** One compact line below the AppBar; hidden while nothing needs a decision. */
export function BotQueueBanner(props: {
  readonly count: number;
  readonly firstTitle: string | null;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  if (props.count <= 0) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.firstTitle === null
          ? gt`${{ count: props.count }} needs your call`
          : gt`${{ count: props.count }} needs your call: ${{ title: props.firstTitle }}`
      }
      onPress={props.onPress}
      className="min-h-11 flex-row items-center gap-2 border-b border-border/60 bg-card px-4 py-2 active:bg-subtle"
    >
      <View className="size-2 shrink-0 rounded-full bg-warning-foreground" />
      <Text className="shrink-0 text-xs font-t3-semibold text-foreground">
        {gt`${plural(
          { count: props.count },
          {
            one: part`${{ count: props.count }} needs your call`,
            other: part`${{ count: props.count }} need your call`,
          },
        )}`}
      </Text>
      {props.firstTitle !== null ? (
        <>
          <Text className="shrink-0 text-xs text-foreground-muted">·</Text>
          <Text
            data-privacy="title"
            className="min-w-0 flex-1 text-xs text-foreground-muted"
            numberOfLines={1}
          >
            {props.firstTitle}
          </Text>
        </>
      ) : (
        <View className="flex-1" />
      )}
      <Text className="shrink-0 text-xs font-t3-medium text-primary-text">{gt`Review`} ›</Text>
    </Pressable>
  );
}
