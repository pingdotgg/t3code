// agy runs a known command found anywhere in the prompt, so a word joiner keeps quoted ones inert.
// A first word with a second slash is a path, not a command.
const QUOTED_SLASH_COMMAND = /(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu;

/** Keeps slash commands in text quoted to a provider from running. */
export const quoteSlashCommands = (text: string): string =>
  text.replace(QUOTED_SLASH_COMMAND, "/\u2060");
