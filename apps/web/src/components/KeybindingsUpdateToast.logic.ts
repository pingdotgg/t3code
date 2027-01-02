import type { ServerConfigStreamEvent } from "@t3tools/contracts/server";
import {
  keybindingIssueKeys,
  keybindingIssuesToastDecision,
  type KeybindingIssuesToastDecision,
} from "@t3tools/client-runtime/keybinding-issues";

export type KeybindingsUpdateToastDecision = KeybindingIssuesToastDecision;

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
      const decision = keybindingIssuesToastDecision(known, issues);
      known = keybindingIssueKeys(issues);
      return decision;
    },
  };
}
