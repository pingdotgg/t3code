import { msg } from "gt-react";

export const botsMessages = {
  // DD-780
  name: msg("Bots"),
  newBot: msg("New Bot"),
  templates: msg("Templates"),
  settings: msg("Settings"),
  enabled: msg("Enabled"),
  disabled: msg("Disabled"),
  nextDue: msg("Next due"),
  deleteBot: msg("Delete Bot"),
  disableBeforeDelete: msg("Disable this Bot before deleting it."),
  deleteConfirmation: msg("Run history and the home directory will be kept."),
  cancel: msg("Cancel"),
  manageBot: msg("Manage Bot"),
  botActions: msg("Bot actions"),
  empty: msg("No Bots yet"),
  loading: msg("Loading…"),
  loadFailed: msg("Could not load Bots."),
  saveFailed: msg("Could not save the Bot."),
  credentialError: msg("Use reference names such as GSC_TOKEN."),
  chooseTemplate: msg("Choose a Template"),
  fromTemplate: msg("From a Template"),
  blankBot: msg("Blank Bot"),
  botName: msg("Name"),
  model: msg("Model"),
  soul: msg("Persona"),
  prompt: msg("Prompt"),
  credentials: msg("Credential reference names"),
  topics: msg("Allowed topics"),
  createBot: msg("Create Bot"),
  save: msg("Save changes"),
  templateSource: msg("Source"),
  templateVersion: msg("Version"),
  builtIn: msg("Built in"),
  imported: msg("Imported"),
  defaultSchedules: msg("Default schedules"),
  importTemplate: msg("Import Template directory…"),
  templateDirectory: msg("Directory on this environment"),
  viewTemplate: msg("View"),
  createFromTemplate: msg("Create Bot from this Template…"),
  usedBy: msg("Used by"),
  none: msg("None"),
  importFailed: msg("Could not import the Template."),
  templateFailed: msg("Could not load Templates."),
  // DD-781 reserves no standalone UI.
  // DD-782
  open: msg("Open Bots"),
  // DD-783
  conversation: msg("Bot conversation"),
  openConversation: msg("Talk to a Bot…"),
  openConversationButton: msg("Open conversation"),
  home: msg("Home directory"),
  templateDefinition: msg("Template definition"),
  deletedConversation: msg("This Bot was deleted. Its conversation is read-only."),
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
