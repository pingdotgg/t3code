import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { memo } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import { ThreadListV2SectionDivider } from "../threads/thread-list-v2-items";
import {
  selectedThreadRowColors,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
} from "../threads/thread-list-v2-row-appearance";
import { BotAvatar } from "./BotAvatar";
import { botRowAppearance } from "./bot-row-appearance";
import type { HomeBotRow } from "./homeBots";
import { useBotMachines } from "./new-bot";

type Pane = "screen" | "sidebar";

const AVATAR_SIZE = 26;

const BotRow = memo(function BotRow(props: {
  readonly row: HomeBotRow;
  readonly pane: Pane;
  readonly selected: boolean;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const appearance = botRowAppearance(props.pane, props.selected);
  const { bot, status } = props.row;
  const working = status.state === "working" || status.state === "thinking";
  const label =
    status.needsYou > 0
      ? gt`${plural({ count: status.needsYou }, { "=1": "Needs you", other: part`${{ count: status.needsYou }} need you` })}`
      : status.state === "blocked"
        ? gt({ context: "a Bot's status: it failed and stopped" })`Stopped`
        : working
          ? gt({ context: "a Bot's status" })`Working`
          : null;
  const spoken = [bot.title, label, status.unread ? gt`Unread` : null]
    .filter((part) => part !== null)
    .join(", ");
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      interactionOpacity={appearance.interactionOpacity}
      className={appearance.className}
      accessibilityRole="button"
      accessibilityLabel={spoken}
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onSelect(bot)}
    >
      <View
        className={cn(
          THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
          "min-h-[44px] flex-row items-center gap-3 py-2",
          sidebarPane && "px-3",
        )}
      >
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={status.state}
          mood={status.mood}
          size={AVATAR_SIZE}
        />
        <Text
          className={cn(
            "min-w-0 flex-1 text-base font-t3-medium",
            props.selected
              ? selectedThreadRowColors.foregroundClassName
              : appearance.foregroundClassName,
          )}
          numberOfLines={1}
        >
          {bot.title}
        </Text>
        {label === null ? null : (
          <Text
            className={cn(
              "shrink-0 text-xs",
              props.selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : status.needsYou > 0
                  ? "font-t3-medium text-warning-foreground"
                  : status.state === "blocked"
                    ? "text-danger-foreground"
                    : appearance.mutedForegroundClassName,
            )}
            numberOfLines={1}
          >
            {label}
          </Text>
        )}
        {status.unread ? <View className="size-2.5 shrink-0 rounded-full bg-primary" /> : null}
      </View>
    </RowPressable>
  );
});

const PINNED_AVATAR_SIZE = 48;

/** A pinned Bot: its avatar large with its name below, beside the other pinned Bots. */
const PinnedBotTile = memo(function PinnedBotTile(props: {
  readonly row: HomeBotRow;
  readonly selected: boolean;
  readonly onSelect: (bot: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const { bot, status } = props.row;
  const spoken = [
    bot.title,
    status.needsYou > 0 ? gt`Needs you` : null,
    status.unread ? gt`Unread` : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
  return (
    <RowPressable
      className={cn("w-[76px] items-center rounded-xl px-1 py-2", props.selected && "bg-subtle")}
      accessibilityRole="button"
      accessibilityLabel={spoken}
      accessibilityState={{ selected: props.selected }}
      onPress={() => props.onSelect(bot)}
    >
      <View>
        <BotAvatar
          threadId={bot.id}
          choice={bot.botConfig?.avatar}
          state={status.state}
          mood={status.mood}
          size={PINNED_AVATAR_SIZE}
        />
        {status.needsYou > 0 ? (
          <View className="absolute -top-0.5 -right-0.5 size-3.5 rounded-full border-2 border-background bg-warning" />
        ) : null}
        {status.unread ? (
          <View className="absolute -right-0.5 -bottom-0.5 size-3.5 rounded-full border-2 border-background bg-primary" />
        ) : null}
      </View>
      <Text className="mt-1.5 w-full text-center text-xs text-foreground" numberOfLines={1}>
        {bot.title}
      </Text>
    </RowPressable>
  );
});

function NewBotRow(props: { readonly pane: Pane; readonly onPress: () => void }) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const appearance = botRowAppearance(props.pane, false);
  return (
    <RowPressable
      interactionClassName={appearance.interactionClassName}
      className={appearance.className}
      accessibilityRole="button"
      accessibilityLabel={gt`New Bot`}
      onPress={props.onPress}
    >
      <View
        className={cn(
          THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
          "min-h-[44px] flex-row items-center gap-3 py-2",
          sidebarPane && "px-3",
        )}
      >
        <View className="items-center justify-center" style={{ width: AVATAR_SIZE }}>
          <SymbolView
            name="plus"
            size={16}
            tintColorClassName={appearance.mutedIconTintClassName}
            type="monochrome"
          />
        </View>
        <Text className={cn("text-base", appearance.mutedForegroundClassName)} numberOfLines={1}>
          {gt`New Bot`}
        </Text>
      </View>
    </RowPressable>
  );
}

/**
 * Bots above the thread list, pinned ones first as large avatars, then a row to start one where
 * a machine can host it.
 */
export function HomeBotSection(props: {
  readonly rows: ReadonlyArray<HomeBotRow>;
  readonly pane: Pane;
  readonly selectedThreadKey: string | null;
  /** The list's machine filter; a new Bot starts there when it can. */
  readonly environmentId: EnvironmentId | null;
  /** A search lists Bots among its results instead. */
  readonly hidden: boolean;
  readonly onSelectBot: (bot: EnvironmentThreadShell) => void;
  readonly onNewBot: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const machines = useBotMachines();
  const newBotEnvironmentId =
    props.environmentId === null
      ? (machines[0]?.environmentId ?? null)
      : machines.some((machine) => machine.environmentId === props.environmentId)
        ? props.environmentId
        : null;
  if (props.hidden || (props.rows.length === 0 && newBotEnvironmentId === null)) return null;
  const pinned = props.rows.filter((row) => row.bot.pinnedAt != null);
  const rest = props.rows.filter((row) => row.bot.pinnedAt == null);
  return (
    <View>
      <ThreadListV2SectionDivider label={gt`Bots`} pane={props.pane} />
      {pinned.length === 0 ? null : (
        <View className="flex-row flex-wrap justify-center gap-x-1 gap-y-2 px-2 pt-1 pb-2">
          {pinned.map((row) => (
            <PinnedBotTile
              key={row.key}
              row={row}
              selected={
                props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey)
              }
              onSelect={props.onSelectBot}
            />
          ))}
        </View>
      )}
      {rest.map((row) => (
        <BotRow
          key={row.key}
          row={row}
          pane={props.pane}
          selected={
            props.selectedThreadKey !== null && row.memberKeys.includes(props.selectedThreadKey)
          }
          onSelect={props.onSelectBot}
        />
      ))}
      {newBotEnvironmentId === null ? null : (
        <NewBotRow pane={props.pane} onPress={() => props.onNewBot(newBotEnvironmentId)} />
      )}
    </View>
  );
}
