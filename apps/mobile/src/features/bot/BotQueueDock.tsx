import {
  BOT_ROUTER_INBOX_KIND_LABELS,
  hasQueueDockContent,
} from "@t3tools/client-runtime/bot-inbox";
import type { BotRouterInboxItem, BotSupervisionLaneSummary, ThreadId } from "@t3tools/contracts";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { use, useState } from "react";
import { Keyboard, Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { ComposerKeyboardVisibleContext } from "../threads/composerKeyboardContext";
import { BotSettledReceiptRow } from "./BotInboxCard";
import type { MobileBotInboxActions } from "./useMobileBotInboxActions";

function inboxPriority(item: BotRouterInboxItem): number {
  if (item.kind === "watchdog_circuit_open") return 0;
  if (item.kind === "watchdog_confirmation") return 1;
  return 2;
}

function lanePriority(lane: BotSupervisionLaneSummary): number {
  return lane.laneStatus === "failed" ? 0 : 1;
}

/**
 * Compact one-line queue above the composer on the Bot tab. Yields space while the keyboard is
 * open when only background lanes are running, and opens into a native Sheet with prioritized
 * sections and a pinned Supervision shortcut.
 */
export function BotQueueDock({
  inbox,
  onOpenThread,
  onOpenSupervision,
}: {
  readonly inbox: MobileBotInboxActions;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenSupervision: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const keyboardVisible = use(ComposerKeyboardVisibleContext);
  const [expanded, setExpanded] = useState(false);
  const items = inbox.items;
  const lanes = inbox.lanes;
  const settledReceipts = inbox.settledReceipts;
  // Settled receipts already render in place in the feed, so the dock only exists for pending
  // decisions or running lanes; otherwise it would leave an idle row above the composer.
  if (!hasQueueDockContent({ items: items.length, lanes: lanes.length })) return null;
  // While typing, give vertical room back to the conversation unless a decision needs attention.
  if (keyboardVisible && items.length === 0 && !expanded) return null;

  const sortedItems = [...items].sort((a, b) => inboxPriority(a) - inboxPriority(b));
  const sortedLanes = [...lanes].sort((a, b) => lanePriority(a) - lanePriority(b));

  const hasCircuit = sortedItems.some((item) => item.kind === "watchdog_circuit_open");
  const dotClass =
    sortedItems.length > 0
      ? hasCircuit
        ? "bg-danger-foreground"
        : "bg-warning-foreground"
      : sortedLanes.some((lane) => lane.laneStatus === "failed")
        ? "bg-danger-foreground"
        : "bg-adaptive-emerald-600-400";
  const parts = [
    sortedItems.length > 0
      ? gt`${plural(
          { count: sortedItems.length },
          {
            one: part`${{ count: sortedItems.length }} needing a decision`,
            other: part`${{ count: sortedItems.length }} needing a decision`,
          },
        )}`
      : null,
    sortedLanes.length > 0
      ? gt`${plural(
          { count: sortedLanes.length },
          {
            one: part`${{ count: sortedLanes.length }} lane running`,
            other: part`${{ count: sortedLanes.length }} lanes running`,
          },
        )}`
      : null,
  ].filter((value): value is string => value !== null);
  const summary = sortedItems[0]?.targetTitle ?? sortedLanes[0]?.targetTitle ?? "";
  const titleLabel = parts.length > 0 ? parts.join(" · ") : (settledReceipts[0]?.actionLabel ?? "");
  const barSummary = parts.length > 0 ? parts.join(" · ") : summary !== "" ? summary : titleLabel;
  const showSectionHeaders =
    [sortedItems.length > 0, sortedLanes.length > 0, settledReceipts.length > 0].filter(Boolean)
      .length > 1;

  return (
    <View className="px-3 pb-2">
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
            {sortedItems.length > 0 ? (
              <View className="gap-1">
                {showSectionHeaders ? (
                  <Text className="px-1 pb-1 text-xs font-t3-semibold text-foreground-muted">
                    {gt`Needs decision`}
                  </Text>
                ) : null}
                {sortedItems.map((item) => {
                  const primary = inbox.resolvePrimaryAction(item);
                  const laneExists =
                    item.laneThreadId !== null &&
                    inbox.existingLaneIds.has(String(item.laneThreadId));
                  // The prompt lives on the target thread for approvals and questions; only fall
                  // back to an existing lane when there is no target. Never push a lane the
                  // server never created.
                  const openId = item.targetThreadId ?? (laneExists ? item.laneThreadId : null);
                  return (
                    <View
                      key={item.id}
                      className="min-h-11 flex-row items-center gap-2.5 border-b border-border/50 py-2"
                    >
                      <Text className="shrink-0 rounded-md bg-secondary px-1.5 py-0.5 text-2xs font-t3-medium text-foreground-muted">
                        {m(BOT_ROUTER_INBOX_KIND_LABELS[item.kind])}
                      </Text>
                      <Pressable
                        className="min-w-0 flex-1"
                        disabled={openId === null}
                        onPress={() => {
                          if (openId === null) return;
                          setExpanded(false);
                          onOpenThread(openId);
                        }}
                      >
                        <Text
                          data-privacy="title"
                          className="text-sm text-foreground"
                          numberOfLines={1}
                        >
                          {item.targetTitle}
                        </Text>
                      </Pressable>
                      {primary !== null ? (
                        <Button
                          label={primary.label}
                          size="compact"
                          tone="secondary"
                          loading={primary.busy}
                          disabled={primary.disabled}
                          onPress={primary.run}
                        />
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            {sortedLanes.length > 0 ? (
              <View className="gap-1">
                {showSectionHeaders ? (
                  <Text className="px-1 pb-1 text-xs font-t3-semibold text-foreground-muted">
                    {gt`Running tasks`}
                  </Text>
                ) : null}
                {sortedLanes.map((lane) => (
                  <View
                    key={String(lane.targetThreadId)}
                    className="min-h-11 flex-row items-center gap-2.5 border-b border-border/50 py-2"
                  >
                    <View
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        lane.laneStatus === "failed"
                          ? "bg-danger-foreground"
                          : "bg-adaptive-emerald-600-400",
                      )}
                    />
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
                {showSectionHeaders ? (
                  <Text className="px-1 pb-1 text-xs font-t3-semibold text-foreground-muted">
                    {gt`Recent`}
                  </Text>
                ) : null}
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
