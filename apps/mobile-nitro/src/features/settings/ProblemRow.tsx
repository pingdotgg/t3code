import { firstSentence } from "@t3tools/client-runtime/provider-page-text";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { showAlert } from "../../ui/uikit.ts";
import { StatusRow } from "./controls.tsx";

/** Shows all of a message that its row has only one line for, and what can be tried again. */
export async function showReason(title: string, reason: string, retry?: () => void): Promise<void> {
  const choice = await showAlert(title, reason, [
    { title: m(msg("Close")), style: "cancel" },
    ...(retry === undefined ? [] : [{ title: m(msg("Try again")) }]),
  ]);
  if (choice === 1) retry?.();
}

/** What went wrong in a section, in one line. Tapping it shows the rest. */
export function ProblemRow({
  title,
  reason,
  retry,
}: {
  readonly title: string;
  readonly reason: string;
  readonly retry?: () => void;
}) {
  return (
    <StatusRow
      title={title}
      tone="danger"
      line={firstSentence(reason)}
      onPress={() => void showReason(title, reason, retry)}
    />
  );
}
