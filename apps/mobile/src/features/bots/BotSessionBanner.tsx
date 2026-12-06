import { useAtomValue } from "@effect/atom-react";
import {
  buildBotConnectionRows,
  selectLiveBotSignInCards,
} from "@t3tools/client-runtime/state/bot-platform";
import { StackActions, useNavigation } from "@react-navigation/native";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { botPlatformEnvironment } from "../../state/botPlatform";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadContextDivider } from "../threads/thread-context-divider";
import { BotSignInCard } from "./BotSignInCard";
import { useBotThread } from "./use-bot-platform";

/** Opens a bot session's feed: a "New session" divider that links to the one before it. */
export function BotSessionBanner(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const iconColor = useResolveClassNames("text-icon-subtle").color ?? "gray";
  const context = useBotThread(props.environmentId, props.threadId);
  if (context === null || context.session.kind !== "main") return null;
  const index = context.mainSessions.findIndex((session) => session.id === context.session.id);
  const previous = index > 0 ? context.mainSessions[index - 1] : undefined;
  if (previous === undefined || previous.threadId === context.session.threadId) return null;
  return (
    <ThreadContextDivider label={gt("New session")} icon="plus.bubble" iconColor={iconColor}>
      <Text className="text-xs text-foreground-muted">·</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt("Open previous session")}
        onPress={() =>
          navigation.dispatch(
            StackActions.push("Thread", {
              environmentId: props.environmentId,
              threadId: previous.threadId,
            }),
          )
        }
        className="justify-center px-3 active:opacity-70"
        style={{ minHeight: 44 }}
      >
        <Text className="font-t3-medium text-xs text-foreground">{gt("Previous session")}</Text>
      </Pressable>
    </ThreadContextDivider>
  );
}

/**
 * An empty bot session: the "New session" divider and a calm invitation to chat, in place of the
 * coding thread's placeholder. Only the centered block takes touches, so sign-in cards below work.
 */
export function BotFeedPlaceholder(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly insets: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly horizontal: number;
  };
}) {
  const gt = useGT();
  const context = useBotThread(props.environmentId, props.threadId);
  if (context === null) return null;
  const { insets } = props;
  const sessionIndex = context.mainSessions.findIndex(
    (session) => session.id === context.session.id,
  );
  const hasPreviousSession = context.session.kind === "main" && sessionIndex > 0;
  return (
    <View
      pointerEvents="box-none"
      style={[
        StyleSheet.absoluteFill,
        {
          left: insets.left,
          right: insets.right,
          alignItems: "center",
          justifyContent: "center",
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingHorizontal: insets.horizontal + 24,
        },
      ]}
    >
      <View className="w-full max-w-[320px] items-center gap-2">
        <View className="w-full">
          <BotSessionBanner environmentId={props.environmentId} threadId={props.threadId} />
        </View>
        {hasPreviousSession ? (
          <Text className="text-center text-xs leading-normal text-foreground-muted">
            {gt(
              "{name} starts fresh from here. Memory and searchable history from earlier sessions stay available.",
              { name: context.bot.name },
            )}
          </Text>
        ) : (
          <>
            <Text className="text-center font-t3-bold text-lg text-foreground">
              {gt("Chat with {name}", { name: context.bot.name })}
            </Text>
            <Text className="text-center text-sm leading-normal text-foreground-secondary">
              {context.bot.description.trim() || gt("Send a message to get started.")}
            </Text>
          </>
        )}
      </View>
    </View>
  );
}

/**
 * Closes a bot's feed with a sign-in card for each of its services that needs one, opened on the
 * waiting card when the bot already asked for that sign-in.
 */
export function BotThreadSignInCards(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const gt = useGT();
  const iconColor = useResolveClassNames("text-icon-subtle").color ?? "gray";
  const context = useBotThread(props.environmentId, props.threadId);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const list = useEnvironmentQuery(
    context === null
      ? null
      : botPlatformEnvironment.connectionsList({
          environmentId: props.environmentId,
          input: { botId: context.bot.id },
        }),
  );
  const canSignIn = useAtomValue(
    botPlatformEnvironment.signInOpen.permissionAtom(props.environmentId),
  );
  const cardList = useEnvironmentQuery(
    context === null || !canSignIn
      ? null
      : botPlatformEnvironment.signInList({
          environmentId: props.environmentId,
          input: { botId: context.bot.id },
        }),
  );
  if (context === null) return null;
  const showPendingFreshDivider =
    context.session.kind === "main" &&
    context.session.endedAt === null &&
    context.session.pendingFreshContext === true;
  const liveCards = selectLiveBotSignInCards(
    cardList.data?.cards ?? [],
    ThreadId.make(props.threadId),
  );
  const liveCardFor = (connectionId: string) =>
    liveCards.find((card) => card.connectionId === connectionId) ?? null;
  const pending =
    list.data === null
      ? []
      : buildBotConnectionRows({
          connections: list.data.connections,
          switches: list.data.switches,
          botId: context.bot.id,
        }).filter(
          (row) =>
            (liveCardFor(row.connection.id) !== null ||
              (row.enabled && (row.needsSignIn || row.expired))) &&
            !dismissed.has(row.connection.id),
        );
  if (pending.length === 0 && !showPendingFreshDivider) return null;
  return (
    <View className="mb-3 gap-3">
      {showPendingFreshDivider ? (
        <View className="items-center gap-1.5 py-1">
          <View className="w-full">
            <ThreadContextDivider
              label={gt("New session")}
              icon="plus.bubble"
              iconColor={iconColor}
            />
          </View>
          <Text className="px-4 text-center text-xs leading-normal text-foreground-muted">
            {gt(
              "{name} starts fresh from here. Memory and searchable history from earlier sessions stay available.",
              { name: context.bot.name },
            )}
          </Text>
        </View>
      ) : null}
      {pending.map((row) => (
        <View key={row.connection.id} className="gap-1.5">
          <BotSignInCard
            environmentId={props.environmentId}
            connection={row.connection}
            botId={context.bot.id}
            threadId={ThreadId.make(props.threadId)}
            liveCard={liveCardFor(row.connection.id)}
          />
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => setDismissed(new Set([...dismissed, row.connection.id]))}
            className="self-end px-1 active:opacity-70"
          >
            <Text className="text-xs text-foreground-muted">
              {gt("Not now", { $context: "dismisses a sign-in prompt" })}
            </Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}
