import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

import { Toast } from "../../ui/index.ts";
import type { TextPreviewResult } from "./DelimitedTablePreview.ts";
import { selectAllWithin } from "./openXml/workerClient.ts";
import { PreviewFailure, previewFailureText } from "./previewShared.ts";

// apps/web LargeTextViewer's copyAll: Select All in a worker-backed preview selects only the drawn
// rows, so Copy of that selection copies the whole file, read by the worker once it is indexed.

export const CopyNotice = Schema.Union([
  Schema.TaggedStruct("copyBusy", {}),
  Schema.TaggedStruct("copyStaged", {}),
  Schema.TaggedStruct("copyFailed", { failure: Schema.NullOr(PreviewFailure) }),
]);
export type CopyNotice = typeof CopyNotice.Type;

const COPY_TOAST = "large-text-copy";

/** The toast apps/web shows for each copy notice. */
export const copyNoticeToast = (m: M, notice: CopyNotice) => {
  switch (notice._tag) {
    case "copyBusy":
      return Toast.add({
        id: COPY_TOAST,
        variant: "info",
        title: m(msg("Another copy is in progress.")),
      });
    case "copyStaged":
      return Toast.add({
        id: COPY_TOAST,
        variant: "info",
        title: m(msg("File ready to copy. Press Copy again.")),
      });
    case "copyFailed":
      return Toast.add({
        id: COPY_TOAST,
        variant: "error",
        title: m(msg("Could not copy file")),
        description:
          notice.failure === null ? m(msg("Try again.")) : previewFailureText(m, notice.failure),
      });
  }
};

const selectsWhole = (node: HTMLElement) => {
  const selection = node.ownerDocument.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  return (
    range.startContainer === node &&
    range.startOffset === 0 &&
    range.endContainer === node &&
    range.endOffset === node.childNodes.length
  );
};

/**
 * Wires Select All and whole-file Copy onto a worker-backed preview `node`. `text` is the whole
 * file when the preview already holds it. Returns the worker-message handler and the cleanup.
 */
export function wholeFileCopy(
  node: HTMLElement,
  worker: Worker,
  text: string | null,
  notify: (notice: CopyNotice) => void,
) {
  let indexed = false;
  let writing = false;
  let staged: string | undefined;
  let closed = false;
  let failure: PreviewFailure | null = null;
  let pending: {
    readonly resolve: (text: string) => void;
    readonly reject: (cause: Error) => void;
    waiting: boolean;
  } | null = null;

  const read = () =>
    new Promise<string>((resolve, reject) => {
      failure = null;
      pending = { resolve, reject, waiting: !indexed };
      if (indexed) worker.postMessage({ type: "copy" }, []);
    });

  const copyAll = async (clipboard: DataTransfer) => {
    const available = text ?? staged;
    if (available !== undefined) {
      clipboard.setData("text/plain", available);
      staged = undefined;
      return;
    }
    if (writing || pending !== null) {
      notify({ _tag: "copyBusy" });
      return;
    }
    writing = true;
    try {
      const contents = read();
      const view = node.ownerDocument.defaultView;
      if (view?.navigator.clipboard?.write && typeof view.ClipboardItem !== "undefined") {
        // Starts the write within the copy gesture while the worker reads the whole file.
        const data = contents.then((value) => new Blob([value], { type: "text/plain" }));
        void data.catch(() => undefined);
        try {
          await view.navigator.clipboard.write([new view.ClipboardItem({ "text/plain": data })]);
          writing = false;
          return;
        } catch {
          // A fresh native copy gesture can write the text if this async write is rejected.
        }
      }
      const value = await contents;
      if (!closed) {
        staged = value;
        notify({ _tag: "copyStaged" });
      }
    } catch {
      if (!closed) notify({ _tag: "copyFailed", failure });
    }
    writing = false;
  };

  const onKeyDown = (event: KeyboardEvent) => selectAllWithin(node, event);
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData || !selectsWhole(node)) return;
    event.preventDefault();
    void copyAll(event.clipboardData);
  };
  node.addEventListener("keydown", onKeyDown);
  node.addEventListener("copy", onCopy);

  const received = (result: TextPreviewResult) => {
    if (result.type === "copy") {
      pending?.resolve(result.text);
      pending = null;
    } else if (result.type === "error") {
      const { type: _type, operation: _operation, ...reason } = result;
      failure = reason;
      pending?.reject(new Error(reason.message));
      pending = null;
    } else if (result.type === "meta" && result.complete && !indexed) {
      indexed = true;
      if (pending?.waiting) {
        pending.waiting = false;
        worker.postMessage({ type: "copy" }, []);
      }
    }
  };
  const close = () => {
    closed = true;
    pending?.reject(new Error("closed"));
    pending = null;
    node.removeEventListener("keydown", onKeyDown);
    node.removeEventListener("copy", onCopy);
  };
  return { received, close };
}
