import type { ServerConfigIssue, ServerConfigStreamEvent } from "@t3tools/contracts/server";

/** The section of Settings → Keybindings that lists rejected entries. */
export const KEYBINDING_ISSUES_ANCHOR_ID = "keybindings-issues";

export type KeybindingsUpdateToastDecision =
  /** Problems went away, so a toast that lists them is out of date. */
  | { readonly _tag: "Close" }
  | { readonly _tag: "Warn"; readonly issues: ReadonlyArray<ServerConfigIssue> };

export function createKeybindingsUpdateToastController() {
  let known: ReadonlySet<string> = new Set();

  return {
    handle: (event: ServerConfigStreamEvent | null): KeybindingsUpdateToastDecision | null => {
      // A file already invalid when the app connects arrives in the snapshot, not as a reload.
      const issues =
        event?.type === "keybindingsUpdated"
          ? event.payload.issues
          : event?.type === "snapshot"
            ? event.config.issues
            : null;
      if (issues === null) return null;

      // Reconnects, saves and the file watcher all resend the same issues, and removing one of
      // several leaves the rest, so only a problem not seen in the last event warns.
      const previous = known;
      known = new Set(issues.map((issue) => issue.message));
      if (issues.some((issue) => !previous.has(issue.message))) return { _tag: "Warn", issues };
      return known.size === previous.size ? null : { _tag: "Close" };
    },
  };
}
