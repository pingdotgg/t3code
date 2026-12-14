import {
  compareBotSupervisionLanes,
  hasQueueDockContent,
  resolveBotSupervisionLaneHeadline,
  summarizeBotSupervisionLanes,
} from "@t3tools/client-runtime/bot-inbox";
import type { BotRouterInboxItem, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { use, useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { ComposerKeyboardVisibleContext } from "../threads/composerKeyboardContext";
import { BotInboxCard, BotSettledReceiptRow } from "./BotInboxCard";
import { BOT_LANE_DOT_CLASS, botLaneDotClass } from "./bot.logic";
import type { MobileBotInboxActions } from "./useMobileBotInboxActions";

function inboxPriority(item: BotRouterInboxItem): number {
  if (item.kind === "watchdog_circuit_open") return 0;
  if (item.kind === "watchdog_confirmation") return 1;
  return 2;
}

/**
 * Compact one-line queue above the composer on the Bot tab. Keeps the conversation feed uncluttered
 * by hosting grouped decisions, per-thread deduplicated updates, running lanes, and settled
 * receipts inside a native Sheet.
 */
export function BotQueueDock({
  inbox,
  onOpenThread,
  onOpenSupervision,
  onOpenLedger,
}: {
  readonly inbox: MobileBotInboxActions;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenSupervision: () => void;
  readonly onOpenLedger?: () => void;
}) {
  const gt = useGT();
  const keyboardVisible = use(ComposerKeyboardVisibleContext);
  const [expanded, setExpanded] = useState(false);
  const { needsYou, updates } = inbox.buckets;
  const lanes = inbox.lanes;
  const settledReceipts = inbox.settledReceipts;
  const totalInboxCount = needsYou.length + updates.length;
  const dockHasContent = hasQueueDockContent({
    items: totalInboxCount,
    lanes: lanes.length,
    receipts: settledReceipts.length,
  });
  if (!expanded && !dockHasContent) {
    return null;
  }
  // While typing, give vertical room back to the conversation unless a decision needs attention.
  if (keyboardVisible && needsYou.length === 0 && !expanded) return null;

  const sortedNeeds = [...needsYou].sort((a, b) => inboxPriority(a) - inboxPriority(b));
  const sortedLanes = [...lanes].sort(compareBotSupervisionLanes);
  const laneHeadline = resolveBotSupervisionLaneHeadline(summarizeBotSupervisionLanes(sortedLanes));

  const hasCircuit = sortedNeeds.some((item) => item.kind === "watchdog_circuit_open");
  const dotClass =
    sortedNeeds.length > 0
      ? hasCircuit
        ? BOT_LANE_DOT_CLASS.failed
        : BOT_LANE_DOT_CLASS.attention
      : laneHeadline
        ? BOT_LANE_DOT_CLASS[laneHeadline.state]
        : BOT_LANE_DOT_CLASS.idle;
  const parts = [
    sortedNeeds.length > 0
      ? gt`${plural(
          { count: sortedNeeds.length },
          {
            one: part`${{ count: sortedNeeds.length }} needing a decision`,
            other: part`${{ count: sortedNeeds.length }} needing a decision`,
          },
        )}`
      : null,
    sortedNeeds.length === 0 && updates.length > 0
      ? gt`${plural(
          { count: updates.length },
          {
            one: part`${{ count: updates.length }} update`,
            other: part`${{ count: updates.length }} updates`,
          },
        )}`
      : null,
    laneHeadline === null
      ? null
      : laneHeadline.state === "running"
        ? gt`${plural(
            { count: laneHeadline.count },
            {
              one: part`${{ count: laneHeadline.count }} task running`,
              other: part`${{ count: laneHeadline.count }} tasks running`,
            },
          )}`
        : laneHeadline.state === "failed"
          ? gt`${plural(
              { count: laneHeadline.count },
              {
                one: part`${{ count: laneHeadline.count }} task failed`,
                other: part`${{ count: laneHeadline.count }} tasks failed`,
              },
            )}`
          : laneHeadline.state === "attention"
            ? gt`${plural(
                { count: laneHeadline.count },
                {
                  one: part`${{ count: laneHeadline.count }} task needs input`,
                  other: part`${{ count: laneHeadline.count }} tasks need input`,
                },
              )}`
            : gt`${plural(
                { count: laneHeadline.count },
                {
                  one: part`${{ count: laneHeadline.count }} supervised task`,
                  other: part`${{ count: laneHeadline.count }} supervised tasks`,
                },
              )}`,
  ].filter((value): value is string => value !== null);
  const summary =
    sortedNeeds[0]?.targetTitle ??
    updates[0]?.targetTitle ??
    sortedLanes[0]?.targetTitle ??
    settledReceipts[0]?.subject ??
    "";
  const titleLabel =
    parts.length > 0
      ? parts.join(" · ")
      : settledReceipts.length > 0
        ? gt`${plural(
            { count: settledReceipts.length },
            {
              one: part`${{ count: settledReceipts.length }} handled`,
              other: part`${{ count: settledReceipts.length }} handled`,
            },
          )}`
        : "";
  const barSummary = parts.length > 0 ? parts.join(" · ") : summary !== "" ? summary : titleLabel;
  const openLedger = () => {
    setExpanded(false);
    if (onOpenLedger !== undefined) {
      onOpenLedger();
      return;
    }
    onOpenSupervision();
  };

  return (
    <View className="px-3 pb-2">
      {dockHasContent ? (
        <View className="overflow-hidden rounded-xl border border-input-border bg-card">
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => {
              Keyboard.dismiss();
              setExpanded((value) => !value);
            }}
            className="min-h-9 flex-row items-center justify-between gap-2.5 px-3 py-1.5 active:bg-subtle"
          >
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              <View className={cn("size-2 shrink-0 rounded-full", dotClass)} />
              <Text className="shrink-0 text-xs font-t3-semibold text-foreground tabular-nums">
                {titleLabel}
              </Text>
              {summary !== "" ? (
                <Text
                  data-privacy="title"
                  className="min-w-0 flex-1 text-xs text-foreground-muted"
                  numberOfLines={1}
                >
                  {summary}
                </Text>
              ) : null}
            </View>
            <SymbolView
              name={expanded ? "chevron.down" : "chevron.up"}
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
        </View>
      ) : null}

      {expanded ? (
        <Sheet title={titleLabel || gt`Bot queue`} onClose={() => setExpanded(false)}>
          <ScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              paddingHorizontal: 16,
              paddingTop: 4,
              paddingBottom: 64,
              gap: 16,
            }}
          >
            {/* Placed at the top of the scroll view so iOS applies automatic header insets
                while Android still shows the action immediately at the 0.5 detent. */}
            <View className="flex-row items-center justify-between gap-3 border-b border-border/60 pb-2.5 pt-1">
              <View className="min-w-0 flex-1 flex-row items-center gap-2">
                <View className={cn("size-2 shrink-0 rounded-full", dotClass)} />
                {barSummary !== "" ? (
                  <Text
                    data-privacy="title"
                    className="min-w-0 flex-1 text-xs text-foreground-muted"
                    numberOfLines={1}
                  >
                    {barSummary}
                  </Text>
                ) : null}
              </View>
              <Button
                label={gt`Open supervision`}
                size="compact"
                tone="secondary"
                onPress={() => {
                  setExpanded(false);
                  onOpenSupervision();
                }}
              />
            </View>

            {sortedNeeds.length > 0 ? (
              <View className="gap-3">
                <Text className="px-1 text-xs font-t3-semibold text-foreground-muted">
                  {gt`Needs you`}
                </Text>
                {sortedNeeds.map((item) => (
                  <BotInboxCard
                    key={item.id}
                    item={item}
                    inbox={inbox}
                    onOpenThread={(threadId) => {
                      setExpanded(false);
                      onOpenThread(threadId);
                    }}
                    onOpenLedger={openLedger}
                  />
                ))}
              </View>
            ) : null}

            {updates.length > 0 ? (
              <View className="gap-1">
                <View className="flex-row items-center justify-between gap-2 px-1 pb-1">
                  <Text className="text-xs font-t3-semibold text-foreground-muted">
                    {gt({ context: "bot inbox low-priority notifications bucket" })`Updates`}
                  </Text>
                  {inbox.permissions.canDismiss ? (
                    <Button
                      label={gt`Clear all`}
                      size="compact"
                      tone="text"
                      loading={inbox.clearingAllUpdates}
                      disabled={inbox.clearingAllUpdates}
                      onPress={() => void inbox.dismissAllUpdates()}
                    />
                  ) : null}
                </View>
                {updates.map((group) => {
                  const busy = inbox.busyGroupKeys.has(group.key) || inbox.clearingAllUpdates;
                  const laneExists =
                    group.laneThreadId !== null &&
                    inbox.existingLaneIds.has(String(group.laneThreadId));
                  const openId = group.targetThreadId ?? (laneExists ? group.laneThreadId : null);
                  const subtitle = [
                    group.milestoneCount > 0
                      ? gt`${plural(
                          { count: group.milestoneCount },
                          {
                            "=1": "Milestone ready",
                            other: part`${{ count: group.milestoneCount }} milestones ready`,
                          },
                        )}`
                      : null,
                    group.mentionCount > 0
                      ? gt`${plural(
                          { count: group.mentionCount },
                          {
                            "=1": "Mentioned",
                            other: part`${{ count: group.mentionCount }} mentions`,
                          },
                        )}`
                      : null,
                  ]
                    .filter((entry): entry is string => entry !== null)
                    .join(" · ");

                  return (
                    <View
                      key={group.key}
                      className="min-h-11 flex-row items-center gap-2.5 border-b border-border/50 py-2"
                    >
                      <Pressable
                        className="min-w-0 flex-1 gap-0.5"
                        disabled={openId === null}
                        onPress={() => {
                          if (openId === null) return;
                          setExpanded(false);
                          onOpenThread(openId);
                        }}
                      >
                        <View className="flex-row items-center gap-1.5">
                          <Text
                            data-privacy="title"
                            className="min-w-0 shrink text-sm font-t3-medium text-foreground"
                            numberOfLines={1}
                          >
                            {group.targetTitle}
                          </Text>
                          {group.items.length > 1 ? (
                            <Text className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-2xs font-t3-semibold text-foreground tabular-nums">
                              ×{group.items.length}
                            </Text>
                          ) : null}
                        </View>
                        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                          {subtitle}
                        </Text>
                      </Pressable>
                      {inbox.permissions.canDismiss ? (
                        <Button
                          label={gt`Dismiss`}
                          size="compact"
                          tone="text"
                          loading={busy}
                          disabled={busy}
                          onPress={() => void inbox.dismissGroup(group)}
                        />
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            {sortedLanes.length > 0 ? (
              <View className="gap-1">
                <Text className="px-1 pb-1 text-xs font-t3-semibold text-foreground-muted">
                  {gt`Supervised tasks`}
                </Text>
                {sortedLanes.map((lane) => (
                  <View
                    key={String(lane.targetThreadId)}
                    className="min-h-11 flex-row items-center gap-2.5 border-b border-border/50 py-2"
                  >
                    <View className={cn("size-2 shrink-0 rounded-full", botLaneDotClass(lane))} />
                    <Text
                      className="min-w-0 flex-1 text-sm text-foreground"
                      data-privacy="title"
                      numberOfLines={1}
                    >
                      {lane.targetTitle}
                    </Text>
                    <Button
                      label={gt({ context: "verb, open a supervision lane" })`View`}
                      size="compact"
                      tone="text"
                      onPress={() => {
                        setExpanded(false);
                        onOpenThread(lane.laneExists ? lane.laneThreadId : lane.targetThreadId);
                      }}
                    />
                  </View>
                ))}
              </View>
            ) : null}

            {settledReceipts.length > 0 ? (
              <View className="gap-1">
                <Text className="px-1 pb-1 text-xs font-t3-semibold text-foreground-muted">
                  {gt`Handled`}
                </Text>
                {settledReceipts.map((receipt) => (
                  <BotSettledReceiptRow key={receipt.id} receipt={receipt} />
                ))}
              </View>
            ) : null}
          </ScrollView>
        </Sheet>
      ) : null}
    </View>
  );
}
