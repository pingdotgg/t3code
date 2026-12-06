import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { hideToast, showToast } from "../../ui/uikit.ts";

type UndoNotice = {
  readonly message: string;
  readonly claim: ReturnType<typeof ThreadUndo.begin>;
  readonly undo: () => Promise<void>;
};

let notice: UndoNotice | null = null;
let expiry: ReturnType<typeof setTimeout> | undefined;

function dismiss() {
  const previous = notice;
  notice = null;
  clearTimeout(expiry);
  previous?.claim.finish();
}

ThreadUndo.subscribe(() => {
  if (notice !== null && !notice.claim.isCurrent()) {
    dismiss();
    hideToast();
  }
});

/** apps/mobile's undo notice: a toast for five seconds, until a newer action replaces it. */
export function showThreadUndoNotice(options: UndoNotice) {
  if (!options.claim.isCurrent()) return;
  dismiss();
  notice = options;
  showToast({
    message: options.message,
    actionTitle: m(msg("Undo")),
    onAction: () => {
      if (notice !== options || !options.claim.isCurrent()) return;
      dismiss();
      void options.undo();
    },
    onDismiss: () => {
      if (notice === options) dismiss();
    },
  });
  expiry = setTimeout(() => {
    if (notice !== options) return;
    dismiss();
    hideToast();
  }, 5_000);
}
