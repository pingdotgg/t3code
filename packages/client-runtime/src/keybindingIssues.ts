import type { ServerConfigIssue } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";

/** What is wrong with a keybinding issue, as a message to resolve where it renders. */
export function keybindingIssueReason(issue: ServerConfigIssue): string {
  if (issue.kind === "keybindings.malformed-config") {
    return msg("The file is not a valid JSON list, so the default shortcuts are in use.");
  }
  switch (issue.invalidField) {
    case "command":
      return msg("This version of T3 Code has no command with this name.");
    case "key":
      return msg("This is not a valid key combination.");
    case "when":
      return msg("The “when” condition is not valid.");
    default:
      // Servers before `entry` existed send only a raw schema error, which is not worth showing.
      return issue.entry === undefined
        ? msg("This entry is not a valid keybinding.")
        : msg("A keybinding needs both a key and a command.");
  }
}
