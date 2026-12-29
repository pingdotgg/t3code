import type { DesktopPreviewDialog } from "@t3tools/contracts/ipc";

type DialogCallback = (accept: boolean, userInput: string) => void;

interface RunDialogInfo {
  readonly dialogType: string;
  readonly messageText: string;
  readonly frame: { readonly origin: string };
}

export interface PageDialogHold {
  /** Answers the pending dialog; with `id`, only when it is still that dialog. */
  readonly answer: (accept: boolean, id?: number) => void;
  /** Drops the pending dialog after Chromium or a CDP client closed it. */
  readonly closed: () => void;
  readonly current: () => DesktopPreviewDialog | undefined;
}

// Ids are process-wide so an answer for a replaced guest's dialog cannot match its successor's.
let nextDialogId = 0;

// Electron shows page dialogs as a native app-modal box from the `-run-dialog` event and never
// closes it when CDP answers. Replacing that listener keeps the dialog pending for the tab's UI.
// Electron does not support `prompt()` and rejects it at once; we keep that.
export function holdPageDialogs(
  contents: NodeJS.EventEmitter,
  changed: () => void,
): PageDialogHold {
  let pending:
    | { readonly dialog: DesktopPreviewDialog; readonly callback: DialogCallback }
    | undefined;
  const closed = () => {
    if (!pending) return;
    pending = undefined;
    changed();
  };
  const answer = (accept: boolean, id?: number) => {
    if (!pending || (id !== undefined && pending.dialog.id !== id)) return;
    const { callback } = pending;
    closed();
    callback(accept, "");
  };
  contents.removeAllListeners("-run-dialog");
  contents.on("-run-dialog", (info: RunDialogInfo, callback: DialogCallback) => {
    if (info.dialogType !== "alert" && info.dialogType !== "confirm") {
      callback(false, "");
      return;
    }
    answer(false);
    nextDialogId += 1;
    pending = {
      callback,
      dialog: {
        id: nextDialogId,
        confirm: info.dialogType === "confirm",
        origin: info.frame.origin,
        message: info.messageText,
      },
    };
    changed();
  });
  contents.on("-cancel-dialogs", closed);
  // Chrome dismisses page dialogs when a navigation starts; a held one would block the commit.
  contents.on(
    "did-start-navigation",
    (event: { readonly isMainFrame: boolean; readonly isSameDocument: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument) answer(false);
    },
  );
  return { answer, closed, current: () => pending?.dialog };
}
