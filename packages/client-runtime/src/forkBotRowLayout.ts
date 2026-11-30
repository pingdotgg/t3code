import { msg } from "gt-i18n";

// Ids are stored in client settings, so never rename one. The "bot" prefix keeps them clear of
// any id upstream adds later.
export const FORK_BOT_ROW_ITEMS = [
  { id: "botIcon", label: msg("Bot icon") },
  { id: "botAsks", label: msg("Asks", { $context: "how many questions a bot has for the user" }) },
  { id: "botStatus", label: msg("Status line", { $context: "a bot's one-line note" }) },
  { id: "botNextRun", label: msg("Next run", { $context: "when a bot's schedule runs next" }) },
  { id: "botGroup", label: msg("Group", { $context: "the group a bot belongs to" }) },
  { id: "botHubReport", label: msg("Last hub report") },
] as const;
export type ForkBotRowItemId = (typeof FORK_BOT_ROW_ITEMS)[number]["id"];

/** Bot rows: name and asks on top, the bot's status line under it, its schedule and group last. */
export const FORK_BOT_DEFAULT_STORED_LAYOUT = {
  top: ["botIcon", "title", "spacer", "botAsks", "time"],
  middle: ["botStatus"],
  bottom: ["botNextRun", "spacer", "botGroup", "agents"],
  hidden: ["projectName", "branch:wide", "pullRequest", "botHubReport"],
};
