import { msg } from "gt-react";

export const FORK_BOTS_SETTINGS_SEARCH_ITEMS = [
  {
    id: "fork-bots-directory",
    title: msg("Bots directory"),
    to: "/settings/scheduled-tasks",
    scope: "environment-defaults",
    searchTerms: [msg("bots bot briefs folder path standing job agent")],
  },
  {
    id: "fork-bot-rows",
    title: msg("Bot rows"),
    to: "/settings/scheduled-tasks",
    searchTerms: [
      msg("customize layout sidebar bot row asks status line next run group hide move"),
    ],
  },
] as const;
