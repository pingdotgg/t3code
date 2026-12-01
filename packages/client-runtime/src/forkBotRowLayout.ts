import { msg } from "gt-i18n";

import type { StoredSidebarRowLayout } from "./threadRowLayout.ts";

// Ids are stored in client settings, so never rename one. The "bot" prefix keeps them clear of
// any id upstream adds later.
export const FORK_BOT_ROW_ITEMS = [
  { id: "botIcon", label: msg("Bot icon") },
  { id: "botAsks", label: msg("Asks", { $context: "how many questions a bot has for the user" }) },
  { id: "botOwed", label: msg("Owed", { $context: "how many acts only the user can do" }) },
  { id: "botStatus", label: msg("Status line", { $context: "a bot's one-line note" }) },
  { id: "botNextRun", label: msg("Next run", { $context: "when a bot's schedule runs next" }) },
  { id: "botGroup", label: msg("Group", { $context: "the group a bot belongs to" }) },
  { id: "botHubReport", label: msg("Last hub report") },
] as const;
export type ForkBotRowItemId = (typeof FORK_BOT_ROW_ITEMS)[number]["id"];

/** Bot rows: one dense line, the asks right after the name so hover controls never move them. */
export const FORK_BOT_DEFAULT_STORED_LAYOUT = {
  top: ["botIcon", "title", "botAsks", "botOwed", "spacer", "time"],
  middle: [],
  bottom: [],
  hidden: [
    "botStatus",
    "botNextRun",
    "botGroup",
    "agents",
    "projectName",
    "branch:wide",
    "pullRequest",
    "botHubReport",
  ],
};

const tokenId = (value: string) => value.split(":")[0];

/** A layout saved before `botOwed` existed gets it right after the asks, not at the line's end. */
export function forkBotStoredLayout(stored: StoredSidebarRowLayout): StoredSidebarRowLayout {
  const values = Object.values(stored).flat();
  if (values.some((value) => tokenId(value) === "botOwed")) return stored;
  return Object.fromEntries(
    Object.entries(stored).map(([line, items]) => [
      line,
      items.flatMap((value) => (tokenId(value) === "botAsks" ? [value, "botOwed"] : [value])),
    ]),
  );
}
