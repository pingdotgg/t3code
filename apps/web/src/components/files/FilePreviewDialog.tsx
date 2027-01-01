import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { isMarkdownFilePath } from "@t3tools/shared/filePreview";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, Suspense, useRef, useState } from "react";

import type { SendAnnotation } from "./RegionComment";
import type { DraftId } from "../../composerDraftStore";
import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { resolveShortcutCommand } from "../../keybindings";
import { lazyPanel } from "../../lib/lazyPanel";
import {
  isElementOfAnyWindow,
  isHTMLElementOfAnyWindow,
  useOwnerWindow,
} from "../../lib/ownerWindow";
import { FILE_PREVIEW_DIALOG_ID } from "../../lib/previewFocus";
import { isMacPlatform } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { closeThreadOverlay, useThreadOverlay } from "../chat/threadOverlayRetention";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { isCodeSearchEscape } from "./fileEditorDismissal";
import { filePreviewDialogAtom, openFileLinkFromChat } from "./fileLinkOpener";
import {
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "./filePreviewMode";

const FilePreviewPanel = lazyPanel(() => import("./FilePreviewPanel"));

interface Opener {
  readonly element: Element | null;
  readonly focusVisible: boolean;
}

function readOpener(doc: Document): Opener {
  let element = doc.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return { element, focusVisible: element?.matches(":focus-visible") ?? false };
}

/**
 * Refocuses the link that opened the dialog the way it was focused. After a mouse click, visible
 * focus would open the link's path tooltip over the links above it.
 */
function refocusOpener({ element, focusVisible }: Opener): false {
  // Opening the file in the panel can have moved focus there already.
  if (
    isHTMLElementOfAnyWindow(element) &&
    element.isConnected &&
    element.ownerDocument.activeElement?.matches(
      "body, [data-slot=dialog-popup], [data-slot=dialog-popup] *",
    ) !== false
  ) {
    element.focus({ preventScroll: true, focusVisible });
  }
  return false;
}

/** Focus starts on the header, and only a key press opens the code's search, so pass it on. */
export function passFindToCode(
  { target, currentTarget, nativeEvent }: ReactKeyboardEvent<HTMLElement>,
  keybindings: ResolvedKeybindingsConfig,
) {
  const viewer = currentTarget.querySelector("diffs-container");
  const code = viewer?.shadowRoot?.querySelector("[data-content]");
  if (!code || !isElementOfAnyWindow(target) || !currentTarget.contains(target)) return;
  if (viewer?.contains(target) || nativeEvent.defaultPrevented) return;
  const context = { previewFocus: true };
  if (resolveShortcutCommand(nativeEvent, keybindings, { context }) !== "preview.find") return;
  // The code answers only its own Find key. The marker keeps app shortcuts on that key from it.
  const mod = isMacPlatform(navigator.platform) ? "metaKey" : "ctrlKey";
  const find = { key: "f", [mod]: true, cancelable: true, composed: true };
  viewer?.setAttribute("data-keybinding-capture", "");
  if (!code.dispatchEvent(new KeyboardEvent("keydown", find))) nativeEvent.preventDefault();
  viewer?.removeAttribute("data-keybinding-capture");
}

function settleDialogFileReveal(
  threadKey: string,
  relativePath: string,
  revealRequestId: number,
): void {
  const entry = appAtomRegistry.get(filePreviewDialogAtom);
  if (
    entry === null ||
    entry.threadKey !== threadKey ||
    entry.value.relativePath !== relativePath ||
    entry.value.line === undefined ||
    entry.value.revealRequestId !== revealRequestId
  ) {
    return;
  }
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: entry.threadKey,
    value: { ...entry.value, line: undefined },
  });
}

// Anything the dialog's content opens in the side panel (a folder, a diff, a browser tab) would
// land behind the dialog, so the dialog gives way to it.
useRightPanelStore.subscribe((state, previous) => {
  const threadKey = appAtomRegistry.get(filePreviewDialogAtom)?.threadKey;
  if (threadKey === undefined) return;
  const changed = (
    field: "byThreadKey" | "userActionRevisionByThreadKey" | "closeRevisionByThreadKey",
  ) => state[field][threadKey] !== previous[field][threadKey];
  if (
    state.byThreadKey[threadKey]?.isOpen &&
    changed("byThreadKey") &&
    changed("userActionRevisionByThreadKey") &&
    !changed("closeRevisionByThreadKey")
  ) {
    closeThreadOverlay(filePreviewDialogAtom);
  }
});

export function FilePreviewDialogHost(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly projectName: string | null;
  readonly projectId: ProjectId | undefined;
  readonly onSendAnnotation?: SendAnnotation;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly workspaceMutationId: string | null;
}) {
  const { threadRef, workspaceRoot, projectName } = props;
  const threadKey = scopedThreadKey(threadRef);
  const file = useThreadOverlay(filePreviewDialogAtom, threadKey);
  const open = file !== null && workspaceRoot !== undefined && projectName !== null;
  const doc = useOwnerWindow().document;
  const [opener, setOpener] = useState(() => readOpener(doc));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpener(readOpener(doc));
  }
  const openPanelFile = (relativePath: string, line?: number) => {
    useRightPanelStore.getState().openFile(threadRef, relativePath, line);
  };
  const savePosition = useRef<(() => void) | null>(null);
  const openInPanel = () => {
    if (file === null) return;
    if (file.attachment) {
      useRightPanelStore.getState().openAttachment(threadRef, file.attachment);
      return;
    }
    const { relativePath, line, revealRequestId } = file;
    // The panel remembers its own Markdown view; keep the one being read.
    if (line === undefined && isMarkdownFilePath(relativePath)) {
      writeLocalStorageValue(
        RENDER_MARKDOWN_STORAGE_KEY,
        readLocalStorageValue(RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY, true, Schema.Boolean),
        true,
        Schema.Boolean,
      );
    }
    // The panel can mount before the dialog unmounts. Move the same reveal with its position.
    savePosition.current?.();
    useRightPanelStore.getState().openFile(threadRef, relativePath, line, "kept", revealRequestId);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        if (eventDetails.reason === "escape-key" && isCodeSearchEscape(eventDetails.event))
          return eventDetails.cancel();
        savePosition.current?.();
        // A link clicked in the dialog may still be looking up its file; it must not reopen this.
        useRightPanelStore.getState().markUserAction(threadRef);
        closeThreadOverlay(filePreviewDialogAtom);
      }}
    >
      <DialogPopup
        id={open ? FILE_PREVIEW_DIALOG_ID : undefined}
        onKeyDown={(event) => passFindToCode(event, props.keybindings)}
        className="h-[min(85dvh,56rem)] max-w-5xl overflow-hidden"
        closeButtonSize="icon-xs"
        finalFocus={() => refocusOpener(opener)}
      >
        {open ? (
          <>
            <DialogTitle className="sr-only" dir="ltr">
              {file.relativePath}
            </DialogTitle>
            <div className="flex shrink-0 justify-end py-2 pe-10">
              <Button variant="ghost" size="xs" onClick={openInPanel}>
                <PanelRightIcon />
                <T>Open in panel</T>
              </Button>
            </div>
            <Suspense fallback={null}>
              <FilePreviewPanel
                dialog
                savePosition={savePosition}
                environmentId={threadRef.environmentId}
                cwd={workspaceRoot}
                projectName={projectName}
                projectId={props.projectId}
                threadRef={threadRef}
                composerDraftTarget={props.composerDraftTarget}
                onSendAnnotation={props.onSendAnnotation}
                keybindings={props.keybindings}
                availableEditors={props.availableEditors}
                openInShortcutEnabled
                relativePath={file.relativePath}
                {...(file.attachment ? { attachment: file.attachment } : {})}
                revealLine={file.line ?? null}
                revealRequestId={file.revealRequestId}
                onSettleReveal={(relativePath, revealRequestId) =>
                  settleDialogFileReveal(threadKey, relativePath, revealRequestId)
                }
                onOpenFile={(path, tabMode) =>
                  openFileLinkFromChat(threadRef, path, undefined, tabMode)
                }
                onNavigateFolder={(path) => openPanelFile(path || ".")}
                folderTrail={undefined}
                onPendingChange={props.onPendingChange}
                selectedFilePending={
                  !file.attachment && props.pendingSurfaceIds.has(`file:${file.relativePath}`)
                }
                workspaceMutationId={props.workspaceMutationId}
              />
            </Suspense>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
