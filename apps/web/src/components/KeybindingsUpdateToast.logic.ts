import type { ServerConfigStreamEvent } from "@t3tools/contracts";

const KEYBINDINGS_TOAST_COOLDOWN_MS = 2_000;

export type KeybindingsUpdateToastDecision =
  | { readonly _tag: "Success" }
  | { readonly _tag: "InvalidConfiguration"; readonly message: string };

export interface KeybindingsUpdateToastController {
  readonly handle: (event: ServerConfigStreamEvent | null) => KeybindingsUpdateToastDecision | null;
}

export function createKeybindingsUpdateToastController(input: {
  readonly now?: () => number;
}): KeybindingsUpdateToastController {
  const now = input.now ?? Date.now;
  let lastToast: { readonly key: string; readonly at: number } | null = null;
  let lastInvalidKey: string | null = null;

  return {
    handle: (event) => {
      // A file already invalid when the app connects arrives in the snapshot, not as a reload.
      const issues =
        event?.type === "keybindingsUpdated"
          ? event.payload.issues
          : event?.type === "snapshot"
            ? event.config.issues
            : null;
      if (issues === null) {
        return null;
      }

      const issue = issues.find((entry) => entry.kind.startsWith("keybindings."));
      const key = issue ? `invalid:${issue.message}` : "success";
      if (event?.type === "snapshot") {
        // Every reconnect sends a snapshot: warn once per distinct problem, never a success toast.
        const alreadyWarned = key === lastInvalidKey;
        lastInvalidKey = issue ? key : null;
        if (!issue || alreadyWarned) {
          return null;
        }
      }
      lastInvalidKey = issue ? key : null;

      const decision: KeybindingsUpdateToastDecision = issue
        ? { _tag: "InvalidConfiguration", message: issue.message }
        : { _tag: "Success" };

      // A save and the server's file watcher each publish the same snapshot,
      // so an identical toast inside the cooldown is the same change twice.
      const currentTime = now();
      if (
        lastToast !== null &&
        lastToast.key === key &&
        currentTime - lastToast.at < KEYBINDINGS_TOAST_COOLDOWN_MS
      ) {
        return null;
      }

      lastToast = { key, at: currentTime };
      return decision;
    },
  };
}
