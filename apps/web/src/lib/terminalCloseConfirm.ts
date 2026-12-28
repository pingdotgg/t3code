import { AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import { getMessages, msg, plural, part } from "gt-react";

import { ensureClientSettingsHydrated, getClientSettings } from "~/hooks/useSettings";

import { requestConfirmDialog } from "~/confirmDialog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readEnvironmentScope } from "~/state/session";
import { knownTerminalSessionsAtom } from "~/state/terminalSessions";
import { resolveThreadArchiveConfirmation } from "@t3tools/client-runtime/state/terminal";

const pendingConfirmations = new Map<Window, number>();

/** Whether a terminal-close action is waiting on settings or user confirmation. */
export function isTerminalCloseConfirmPending(view: Window): boolean {
  return pendingConfirmations.has(view);
}

export async function confirmTerminalClose(
  labels: readonly [string, ...string[]],
  view: Window,
): Promise<boolean> {
  const m = await getMessages();
  pendingConfirmations.set(view, (pendingConfirmations.get(view) ?? 0) + 1);
  try {
    let shouldConfirm = true;
    try {
      await ensureClientSettingsHydrated();
      shouldConfirm = getClientSettings().confirmTerminalClose;
    } catch {
      // If saved settings cannot be read, keep the destructive confirmation.
    }
    if (view.closed) return false;
    if (!shouldConfirm) return true;
    return (
      (await requestConfirmDialog(
        labels.length === 1
          ? [
              m(msg`Close terminal "${{ label: labels[0] }}"?`),
              m(msg("This stops the running process and clears its history.")),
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
                msg`This stops their running processes and clears their histories: ${{ labels: labels.map((label) => `"${label}"`).join(", ") }}.`,
              ),
            ].join("\n"),
        { variant: "destructive" },
        view,
      )) ?? false
    );
  } catch {
    return false;
  } finally {
    const remaining = pendingConfirmations.get(view)! - 1;
    if (remaining === 0) pendingConfirmations.delete(view);
    else pendingConfirmations.set(view, remaining);
  }
}

/** Archiving closes the thread's terminals, so this also stands in for the terminal close question. */
export async function confirmThreadArchive(
  { environmentId, threadId }: ScopedThreadRef,
  title: string,
  view: Window,
): Promise<boolean> {
  const m = await getMessages();
  let settings = { confirmThreadArchive: true, confirmTerminalClose: true };
  try {
    await ensureClientSettingsHydrated();
    settings = getClientSettings();
  } catch {
    // If saved settings cannot be read, keep the destructive confirmation.
  }
  const sessions =
    settings.confirmTerminalClose && readEnvironmentScope(environmentId, AuthTerminalReadScope)
      ? appAtomRegistry.get(knownTerminalSessionsAtom(environmentId, threadId))
      : null;
  const question = m(msg`Archive thread "${{ title }}"?`);
  const confirmation = resolveThreadArchiveConfirmation({ settings, sessions });
  if (confirmation.kind === "running-terminals") {
    const labels = confirmation.sessions.map(
      ({ target, state }) =>
        `"${resolveTerminalSessionLabel(target.terminalId, state.summary, m)}"`,
    );
    const consequence = m(
      msg`This stops running terminal processes and clears their histories: ${{ labels: labels.join(", ") }}.`,
    );
    return (
      (await requestConfirmDialog(
        `${question}\n${consequence}`,
        { variant: "destructive" },
        view,
      )) ?? false
    );
  }
  if (confirmation.kind === "terminal-state-unavailable") {
    return (await requestConfirmDialog(question, { variant: "destructive" }, view)) ?? false;
  }
  if (confirmation.kind === "none") return true;
  return (await requestConfirmDialog(question, undefined, view)) ?? false;
}
