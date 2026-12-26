import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { filePreviewKind, isMarkdownFilePath } from "@t3tools/shared/filePreview";
import { createContext } from "react";

import { getClientSettings } from "../../hooks/useSettings";
import {
  nextFileRevealRequestId,
  rightPanelHostRef,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { makeThreadOverlayAtom } from "../chat/threadOverlayRetention";

type FileLinkOpener = ReturnType<typeof useRightPanelStore.getState>["openFile"];

/** The side panel, unless the surface hosts the file dialog: a link elsewhere would open nothing. */
export const FileLinkOpenerContext = createContext<FileLinkOpener>((...args) =>
  useRightPanelStore.getState().openFile(...args),
);

interface PreviewFile {
  readonly relativePath: string;
  readonly line: number | undefined;
  readonly attachment?: ChatFileAttachment;
}

export const filePreviewDialogAtom = makeThreadOverlayAtom<
  PreviewFile & {
    readonly revealRequestId: number;
  }
>("file-preview-dialog");

function openDialog(threadRef: ScopedThreadRef, file: PreviewFile) {
  // A side chat's links open over the thread whose panel holds it.
  const hostRef = rightPanelHostRef(threadRef);
  // An earlier link may still be looking up its file; the newer click wins.
  useRightPanelStore.getState().markUserAction(hostRef);
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: scopedThreadKey(hostRef),
    value: { ...file, revealRequestId: nextFileRevealRequestId() },
  });
}

function fileOpener(origin: "chat" | "workspace"): FileLinkOpener {
  return (...args) => {
    const [threadRef, relativePath, line, tabMode] = args;
    const settings = getClientSettings();
    const inDialog = isMarkdownFilePath(relativePath)
      ? settings.markdownOpenMode === "dialog"
      : origin === "chat" && settings.fileLinkOpenTarget === "dialog";
    if (inDialog && tabMode !== "kept" && relativePath !== "." && !/[\\/]$/.test(relativePath)) {
      openDialog(threadRef, { relativePath, line });
      return;
    }
    useRightPanelStore.getState().openFile(...args);
  };
}

export const openWorkspaceFile = fileOpener("workspace");
export const openFileLinkFromChat = fileOpener("chat");

export function openAttachmentFromChat(threadRef: ScopedThreadRef, attachment: ChatFileAttachment) {
  if (
    getClientSettings().markdownOpenMode === "dialog" &&
    filePreviewKind(attachment) === "markdown"
  ) {
    openDialog(threadRef, { attachment, relativePath: attachment.name, line: undefined });
    return;
  }
  useRightPanelStore.getState().openAttachment(threadRef, attachment);
}
