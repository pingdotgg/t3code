import type { ServerConfigIssue, ServerRemoveKeybindingInput } from "@t3tools/contracts/server";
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

/** The input that removes a rejected entry, or null when it can only be fixed in the file. */
export function removableKeybindingIssueTarget(
  issue: ServerConfigIssue,
): ServerRemoveKeybindingInput | null {
  if (issue.kind !== "keybindings.invalid-entry") return null;
  const { key, command, when } = issue.entry ?? {};
  if (key === undefined || command === undefined) return null;
  // A `when` that is not a string is left out, so these fields would name a different entry.
  if (issue.invalidField === "when" && when === undefined) return null;
  return { key, command, ...(when === undefined ? {} : { when }) };
}

/** The section of Settings → Keybindings that lists rejected entries. */
export const KEYBINDING_ISSUES_ANCHOR_ID = "keybindings-issues";

/** How many issues the warning toast lists before "N more". */
export const KEYBINDING_ISSUES_TOAST_LIMIT = 3;

export type KeybindingIssuesToastDecision =
  /** Problems went away, so a toast that lists them is out of date. */
  | { readonly _tag: "Close" }
  | { readonly _tag: "Warn"; readonly issues: ReadonlyArray<ServerConfigIssue> };

/** What identifies each issue across reloads: not its index, which shifts when one is removed. */
export function keybindingIssueKeys(
  issues: ReadonlyArray<ServerConfigIssue>,
): ReadonlyArray<string> {
  return issues.map((issue) =>
    JSON.stringify([issue.message, "entry" in issue ? issue.entry : null]),
  );
}

/**
 * Whether the warning toast shows or closes for `issues`, given the keys of the issues the last
 * config carried. Reconnects, saves and the file watcher all resend the same issues, and removing
 * one of several leaves the rest, so only a problem not seen in the last config warns.
 */
export function keybindingIssuesToastDecision(
  previous: ReadonlyArray<string>,
  issues: ReadonlyArray<ServerConfigIssue>,
): KeybindingIssuesToastDecision | null {
  const known = keybindingIssueKeys(issues);
  if (known.length > previous.length || known.some((key) => !previous.includes(key))) {
    return { _tag: "Warn", issues };
  }
  return known.length === previous.length ? null : { _tag: "Close" };
}
