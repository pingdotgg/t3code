import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import type { ReactNode } from "react";

/** What a bot row draws beyond an ordinary thread card. */
export interface ForkBotRowView {
  /** A group lead's row reads as its group. */
  readonly label?: ReactNode;
  readonly inGroup: boolean;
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

/** Bot rows sit on the Bots tray; a group's members indent past a guide line. */
export function forkBotRowItemClassName(bot: Pick<ForkBotRowView, "inGroup">) {
  return bot.inGroup
    ? "-mb-px bg-sidebar-control-surface px-0.5 py-0 pb-px relative ps-10.5 before:absolute before:inset-y-0 before:start-8.75 before:w-px before:bg-sidebar-border"
    : "-mb-px bg-sidebar-control-surface px-0.5 py-0 pb-px";
}
