import type { ServerConfigIssue, ServerConfigStreamEvent } from "@t3tools/contracts/server";

/** The section of Settings → Keybindings that lists rejected entries. */
export const KEYBINDING_ISSUES_ANCHOR_ID = "keybindings-issues";

export type KeybindingsUpdateToastDecision =
  /** Problems went away, so a toast that lists them is out of date. */
  | { readonly _tag: "Close" }
  | { readonly _tag: "Warn"; readonly issues: ReadonlyArray<ServerConfigIssue> };

export function createKeybindingsUpdateToastController() {
  let known: ReadonlyArray<string> = [];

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
      // Without the index, which shifts when an earlier entry is removed.
      known = issues.map((issue) =>
        JSON.stringify([issue.message, "entry" in issue ? issue.entry : null]),
      );
      if (known.length > previous.length || known.some((key) => !previous.includes(key))) {
        return { _tag: "Warn", issues };
      }
      return known.length === previous.length ? null : { _tag: "Close" };
    },
  };
}
