import { msg, plural, part } from "gt-react";

import { ensureClientSettingsHydrated, getClientSettings } from "~/hooks/useSettings";
import { readLocalApi } from "~/localApi";
import { m } from "~/i18n/messages";
import { requestConfirmDialog } from "~/confirmDialog";

const pendingConfirmations = new Map<Window, number>();

/** Whether a terminal-close action is waiting on settings or user confirmation. */
export function isTerminalCloseConfirmPending(view: Window): boolean {
  return pendingConfirmations.has(view);
}

export async function confirmTerminalClose(
  labels: readonly [string, ...string[]],
  view?: Window,
): Promise<boolean> {
  const owner = view ?? globalThis.window;
  pendingConfirmations.set(owner, (pendingConfirmations.get(owner) ?? 0) + 1);
  try {
    let shouldConfirm = true;
    try {
      await ensureClientSettingsHydrated();
      shouldConfirm = getClientSettings().confirmTerminalClose;
    } catch {
      // If saved settings cannot be read, keep the destructive confirmation.
    }
    if (owner?.closed) return false;
    if (!shouldConfirm) return true;
    const message =
      labels.length === 1
        ? [
            m(msg`Close "${{ label: labels[0] }}"?`),
            m(msg("This ends its shell and anything running in it, and clears its history.")),
          ].join("\n")
        : [
            m(
              msg`Close ${plural(
                { count: labels.length },
                {
                  one: part`${{ count: labels.length }} terminal`,
                  other: part`${{ count: labels.length }} terminals`,
                },
              )}?`,
            ),
            m(
              msg(
                "This ends their shells and anything running in them, and clears their histories.",
              ),
            ),
          ].join("\n");
    const answer = view
      ? requestConfirmDialog(message, { variant: "destructive" }, view)
      : readLocalApi()?.dialogs.confirm(message, { variant: "destructive" });
    return (await answer) ?? false;
  } catch {
    return false;
  } finally {
    const remaining = pendingConfirmations.get(owner)! - 1;
    if (remaining === 0) pendingConfirmations.delete(owner);
    else pendingConfirmations.set(owner, remaining);
  }
}
