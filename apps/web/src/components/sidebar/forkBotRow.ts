import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";

/** What a bot row draws beyond an ordinary thread card. */
export interface ForkBotRowView {
  /** A group lead's row reads as its group. */
  readonly label?: ReactNode;
  /** 1 for a group's member or a bot's nested thread, 2 for a thread under a member. */
  readonly indent: 0 | 1 | 2;
  readonly dimmed: boolean;
  /** Waiting on the user: the row shows its own Awaiting Input status, as any thread does. */
  readonly urgent: boolean;
  /** Shown in the time's place; null keeps the time. */
  readonly status: ReactNode;
  /** The bot-only layout items. */
  readonly item: (token: SidebarRowToken) => ReactNode;
  readonly tooltipLine: ReactNode;
  /** A control shown on hover beside the row's own, such as a group's Show all. */
  readonly hoverAction?: ReactNode;
}

/** Bot rows sit on the Bots tray; group members and nested threads indent past a guide line. */
export function forkBotRowItemClassName(bot: Pick<ForkBotRowView, "indent">) {
  const tray = "-mb-px bg-sidebar-control-surface px-0.5 py-0 pb-px";
  if (bot.indent === 0) return tray;
  return cn(
    tray,
    "relative before:absolute before:inset-y-0 before:w-px before:bg-sidebar-border",
    bot.indent === 1 ? "ps-10.5 before:start-8.75" : "ps-15 before:start-13.25",
  );
}
