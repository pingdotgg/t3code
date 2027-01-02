export const T3_CODE_DOCS_URL = "https://t3.codes/docs";

/** Triage from a terminal, for a machine the app cannot reach or start it on. */
export const TRIAGE_CLI_COMMAND = "npx t3 triage";

export type HelpTopic = "ask" | "triage";

/** A new window receives the same menu action in its URL before its renderer can listen. */
export const HELP_MENU_PARAM = "startHelp";
export const ASK_MENU_ACTION = "help.ask";
export const START_TRIAGE_MENU_ACTION = "help.triage";

export function helpMenuTopic(action: unknown): HelpTopic | null {
  if (action === ASK_MENU_ACTION) return "ask";
  if (action === START_TRIAGE_MENU_ACTION) return "triage";
  return null;
}

export const ASK_SEARCH_TERMS = [
  "ask",
  "help",
  "learn",
  "setup",
  "provider",
  "remote",
  "mobile",
  "screenshot",
];
