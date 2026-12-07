import {
  formatBotStateValue,
  parseBotStateEntries,
  selectPendingBotDecisions,
} from "@t3tools/client-runtime/state/bot-platform-cockpit";
import type {
  BotCockpitAppSnapshot,
  BotDecision,
  BotDecisionResolution,
  BotProfile,
} from "@t3tools/contracts";
import { ScrollView, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { BotDecisionCard } from "./BotDecisionCard";

/**
 * A bot's living cockpit on a phone: what waits on a person, the state it keeps, and whether its
 * workspace app is built. Chat stays the steering lane beside this pane.
 */
export function BotCockpitPane(props: {
  readonly bot: BotProfile;
  readonly snapshot: BotCockpitAppSnapshot | null;
  readonly decisions: ReadonlyArray<BotDecision>;
  readonly nowMs: number;
  readonly refreshing?: boolean;
  readonly onResolveDecision: (
    decision: BotDecision,
    resolution: BotDecisionResolution,
    note?: string,
  ) => void;
  readonly onRefresh: () => void;
  /** Omitted where the chat is already beside the pane, so no button offers to reach it. */
  readonly onSendPrompt?: () => void;
}) {
  const pending = selectPendingBotDecisions(props.decisions, props.nowMs);
  const stateViews = parseBotStateEntries(props.snapshot?.state ?? []);
  const assets = props.snapshot?.assets ?? [];
  const hasApp = props.snapshot?.hasApp === true;
  const updatedAt = props.snapshot?.updatedAt ?? null;
  const refreshing = props.refreshing === true;
  const empty = pending.length === 0 && stateViews.length === 0 && !hasApp;
  return (
    <ScrollView
      className="flex-1"
      contentContainerClassName="gap-5 px-4 py-4"
      showsVerticalScrollIndicator={false}
    >
      {empty ? (
        <View className="items-center gap-2 rounded-2xl border border-border-subtle bg-grouped-card px-6 py-8">
          <SymbolView
            name="square.grid.2x2"
            size={22}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <Text className="text-center font-t3-medium text-base text-foreground">
            {"Nothing to show yet"}
          </Text>
          <Text className="text-center text-sm leading-5 text-foreground-muted">
            {`Ask ${props.bot.name} to build its cockpit, or send a prompt to get started.`}
          </Text>
          <View className="flex-row items-center gap-3 pt-2">
            {props.onSendPrompt === undefined ? null : (
              <Button
                label={"Send a prompt"}
                icon="bubble.left"
                tone="primary"
                onPress={props.onSendPrompt}
              />
            )}
            <Button
              label={"Refresh"}
              tone="text"
              loading={refreshing}
              disabled={refreshing}
              onPress={props.onRefresh}
            />
          </View>
        </View>
      ) : (
        <>
          {pending.length === 0 ? null : (
            <View className="gap-3">
              <View className="flex-row items-center justify-between px-1">
                <Text className="font-t3-bold text-sm text-foreground">{"Waiting on you"}</Text>
                <Text className="text-xs text-foreground-muted">{pending.length}</Text>
              </View>
              {pending.map((decision) => (
                <BotDecisionCard
                  key={decision.id}
                  decision={decision}
                  botName={props.bot.name}
                  onResolve={(resolution, note) =>
                    props.onResolveDecision(decision, resolution, note)
                  }
                />
              ))}
            </View>
          )}
          {stateViews.length === 0 ? null : (
            <View className="gap-3">
              <Text className="px-1 font-t3-bold text-sm text-foreground">{"State"}</Text>
              <View className="flex-row flex-wrap gap-2">
                {stateViews.map((view) => (
                  <View
                    key={view.key}
                    className="min-w-[45%] flex-1 gap-1 rounded-2xl border border-border-subtle bg-grouped-card p-3"
                  >
                    <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                      {view.key}
                    </Text>
                    <Text className="font-t3-medium text-base text-foreground" numberOfLines={3}>
                      {formatBotStateValue(view.value) || "None"}
                    </Text>
                    {view.parsed ? null : (
                      <Text className="text-2xs text-warning-foreground">{"Unreadable value"}</Text>
                    )}
                  </View>
                ))}
              </View>
            </View>
          )}
          <View className="gap-3">
            <Text className="px-1 font-t3-bold text-sm text-foreground">{"Workspace app"}</Text>
            <View className="gap-2 rounded-2xl border border-border-subtle bg-grouped-card p-4">
              <View className="flex-row items-center gap-2">
                <SymbolView
                  name={hasApp ? "checkmark.circle.fill" : "circle.dashed"}
                  size={16}
                  tintColorClassName={hasApp ? "accent-primary" : "accent-foreground-muted"}
                  type="monochrome"
                />
                <Text className="min-w-0 flex-1 text-sm text-foreground">
                  {hasApp ? "App built" : "No app yet"}
                </Text>
              </View>
              <Text className="text-xs text-foreground-muted">
                {`${assets.length === 1 ? `${assets.length} file` : `${assets.length} files`}`}
              </Text>
              {updatedAt === null ? null : (
                <View className="flex-row items-center gap-1">
                  <Text className="text-xs text-foreground-muted">{"Updated"}</Text>
                  <RelativeTime timestamp={updatedAt} />
                </View>
              )}
              <Button
                label={"Refresh"}
                icon="arrow.clockwise"
                tone="secondary"
                size="compact"
                loading={refreshing}
                disabled={refreshing}
                onPress={props.onRefresh}
              />
            </View>
          </View>
        </>
      )}
    </ScrollView>
  );
}
