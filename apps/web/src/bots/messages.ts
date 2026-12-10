import { msg } from "gt-react";

export const botsMessages = {
  // DD-780
  name: msg("Bots"),
  newBot: msg("New Bot"),
  templates: msg("Templates"),
  settings: msg("Settings"),
  // DD-781 reserves no standalone UI.
  // DD-782
  open: msg("Open Bots"),
  // DD-783
  conversation: msg("Bot conversation"),
  openConversation: msg("Talk to a Bot…"),
  home: msg("Home directory"),
  // DD-784
  runs: msg("Runs"),
  schedule: msg("Schedule"),
  // DD-785 adds handoff copy to the existing thread UI.
  // DD-786
  activity: msg("Activity log"),
  openActivity: msg("Open activity"),
  // DD-787
  inbox: msg("Inbox"),
  openInbox: msg("Open Inbox"),
  // DD-788 reserves no standalone UI.
} as const;
