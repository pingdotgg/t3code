import type { ServerConfigStreamEvent } from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";

import { m } from "../i18n/messages";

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
      const skipped = issues.filter((entry) => entry.kind === "keybindings.invalid-entry").length;
      const message =
        skipped > 1
          ? m(
              msg`${plural(
                { count: skipped },
                {
                  one: part`Skipped ${{ count: skipped }} invalid shortcut in ${{ file: "keybindings.json" }}. Other shortcuts still work.`,
                  other: part`Skipped ${{ count: skipped }} invalid shortcuts in ${{ file: "keybindings.json" }}. Other shortcuts still work.`,
                },
              )}`,
            )
          : issue?.message;
      const key = issue
        ? `invalid:${JSON.stringify(
            issues
              .filter((entry) => entry.kind.startsWith("keybindings."))
              .map((entry) => entry.message),
          )}`
        : "success";
      const alreadyWarned = key === lastInvalidKey;
      lastInvalidKey = issue ? key : null;
      // Every reconnect sends a snapshot: warn once per distinct problem, never a success toast.
      if (event?.type === "snapshot" && (!issue || alreadyWarned)) {
        return null;
      }

      const decision: KeybindingsUpdateToastDecision =
        message !== undefined ? { _tag: "InvalidConfiguration", message } : { _tag: "Success" };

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
