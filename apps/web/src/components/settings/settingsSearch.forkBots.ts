import { msg } from "gt-react";

export const FORK_BOTS_SETTINGS_SEARCH_ITEMS = [
  {
    id: "fork-bots-directory",
    title: msg("Bots directory"),
    to: "/settings/bots",
    scope: "environment-defaults",
    searchTerms: [msg("bots bot briefs folder path standing job agent")],
  },
  {
    id: "fork-bot-hub-url",
    title: msg("Hub endpoint"),
    to: "/settings/bots",
    scope: "environment-defaults",
    searchTerms: [msg("hub ingest run post bot runs health job")],
  },
  {
    id: "fork-bot-hub-bearer",
    title: msg("Hub bearer"),
    to: "/settings/bots",
    scope: "environment-defaults",
    searchTerms: [msg("hub token bearer 1password op reference")],
  },
  {
    id: "fork-bot-rows",
    title: msg("Bot rows"),
    to: "/settings/bots",
    searchTerms: [
      msg("customize layout sidebar bot row asks status line next run group hide move"),
    ],
  },
  {
    id: "fork-bot-queue",
    title: msg({ context: "decisions and acts the bots wait on" })`Your queue`,
    to: "/settings/bots",
    searchTerms: [msg("bots asks owed decide do due items waiting on me")],
  },
  {
    id: "fork-bots-map",
    title: msg("Bots map"),
    to: "/settings/bots",
    searchTerms: [msg("fleet graph links groups lead who hands work to")],
  },
] as const;
