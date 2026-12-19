import type {
  BotTokenUsageItem,
  BotTokenUsageSource,
  BotTokenUsageWindow,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

// Tints toward white rather than the background, which would sink them into a dark theme.
const primary = (percent: number) => `color-mix(in oklab, var(--primary) ${percent}%, white)`;

export const SOURCE_COLORS: Record<BotTokenUsageSource, string> = {
  main: primary(100),
  routine: primary(55),
  delegation: primary(28),
};

/** Work the bot did on its own: routines and delegations, drawn hatched beside the solid main. */
export const OWN_WORK_FILL = `repeating-linear-gradient(135deg, ${primary(55)} 0 2px, ${primary(28)} 2px 4px)`;

// Teal, apart from the gray token types and the primary sources; 3:1 or more on white and on black.
export const OTHER_REQUESTS_COLOR = "oklch(0.6 0.118 184.704)";

export const OTHER_REQUESTS_LABEL = msg({
  context: "token type: other requests the same agent made, such as compaction and subagents",
})`Other requests`;

export const SOURCE_LABELS = {
  main: msg({ context: "token usage source: runs a person or another agent started" })`Main`,
  routine: msg({ context: "token usage source: runs scheduled tasks started" })`Routines`,
  delegation: msg({ context: "token usage source: tasks the bot delegated" })`Delegations`,
} satisfies Record<BotTokenUsageSource, unknown>;

export const WINDOW_LABELS = {
  "24h": msg`Last 24 hours`,
  "7d": msg`Last 7 days`,
  "30d": msg`Last 30 days`,
} satisfies Record<BotTokenUsageWindow, unknown>;

export function botTokenUsageItemTitle(item: BotTokenUsageItem, resolve: MessageResolver) {
  if (item.source === "main")
    return resolve(msg({ context: "the bot's own conversation" })`Main conversation`);
  if (item.title !== null && item.title.trim() !== "") return item.title;
  return item.source === "routine"
    ? resolve(msg`Deleted routine`)
    : resolve(msg({ context: "a task the bot delegated" })`Delegated task`);
}

export type DelegationState = "running" | "waiting" | "failed" | "stopped" | "done";

export function delegationState(status: string | null): DelegationState {
  switch (status) {
    case "running":
    case "pending":
      return "running";
    case "waiting":
      return "waiting";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
    default:
      return "done";
  }
}
