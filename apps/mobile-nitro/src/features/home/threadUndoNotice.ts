import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { msg, part, plural } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { showToast } from "../../ui/uikit.ts";

export interface ThreadUndoClaim {
  readonly isCurrent: () => boolean;
  readonly finish: () => void;
}

type UndoNotice = {
  readonly action: "Settled" | "Snoozed" | "Unpinned" | "MovedToCaptain" | "RemovedFromCaptain";
  readonly count?: number;
  readonly sequence?: number;
  readonly claim: ThreadUndoClaim;
  readonly undo: () => Promise<void>;
};

const MESSAGES: Record<UndoNotice["action"], string> = {
  Settled: msg("Settled thread"),
  Snoozed: msg("Snoozed thread"),
  Unpinned: msg("Unpinned thread"),
  MovedToCaptain: msg("Moved to captain"),
  RemovedFromCaptain: msg("Removed from captain"),
};

function noticeMessage(action: UndoNotice["action"], count: number): string {
  if (count <= 1) return m(MESSAGES[action]);
  if (action === "Settled") {
    return m(
      msg`${plural(
        { count },
        {
          one: part`Settled ${{ count }} thread`,
          other: part`Settled ${{ count }} threads`,
        },
      )}`,
    );
  }
  if (action === "Snoozed") {
    return m(
      msg`${plural(
        { count },
        {
          one: part`Snoozed ${{ count }} thread`,
          other: part`Snoozed ${{ count }} threads`,
        },
      )}`,
    );
  }
  return m(
    msg`${plural(
      { count },
      {
        one: part`Unpinned ${{ count }} thread`,
        other: part`Unpinned ${{ count }} threads`,
      },
    )}`,
  );
}

let notice: UndoNotice | null = null;
let latestPublishedSequence = 0;
let expiry: ReturnType<typeof setTimeout> | undefined;
let hideNoticeToast = () => {};

function dismiss() {
  const previous = notice;
  notice = null;
  clearTimeout(expiry);
  previous?.claim.finish();
}

ThreadUndo.subscribe(() => {
  if (notice !== null && !notice.claim.isCurrent()) {
    dismiss();
    hideNoticeToast();
  }
});

/** apps/mobile's undo notice: a toast for five seconds, until a newer action replaces it. */
export function showThreadUndoNotice(options: UndoNotice) {
  const sequence = options.sequence ?? ThreadUndo.nextSequence();
  if (!options.claim.isCurrent() || sequence < latestPublishedSequence) {
    options.claim.finish();
    return;
  }
  latestPublishedSequence = sequence;
  dismiss();
  notice = options;
  hideNoticeToast = showToast({
    message: noticeMessage(options.action, options.count ?? 1),
    actionTitle: m(msg("Undo")),
    inSidebar: true,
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
    hideNoticeToast();
  }, 5_000);
}
