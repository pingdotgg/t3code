import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, Suspense, useEffect, useState } from "react";

import type { DraftId } from "../../composerDraftStore";
import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { getClientSettings } from "../../hooks/useSettings";
import { resolveShortcutCommand } from "../../keybindings";
import { lazyPanel } from "../../lib/lazyPanel";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { FILE_PREVIEW_DIALOG_ID } from "../../lib/previewFocus";
import { isMacPlatform } from "../../lib/utils";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  closeThreadOverlay,
  makeThreadOverlayAtom,
  useThreadOverlay,
} from "../chat/ChatOverlayHosts";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { FileLinkOpenerContext } from "./fileLinkOpener";
import {
  isMarkdownPreviewFile,
  RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY,
  RENDER_MARKDOWN_STORAGE_KEY,
} from "./filePreviewMode";

const FilePreviewPanel = lazyPanel(() => import("./FilePreviewPanel"));

const filePreviewDialogAtom = makeThreadOverlayAtom<{
  readonly relativePath: string;
  readonly line: number | undefined;
  readonly revealRequestId: number;
}>("file-preview-dialog");
let lastRevealRequestId = 0;

interface Opener {
  readonly element: Element | null;
  readonly focusVisible: boolean;
}

function readOpener(doc: Document): Opener {
  const element = doc.activeElement;
  return { element, focusVisible: element?.matches(":focus-visible") ?? false };
}

/**
 * Refocuses the link that opened the dialog the way it was focused. After a mouse click, visible
 * focus would open the link's path tooltip over the links above it.
 */
function refocusOpener({ element, focusVisible }: Opener): false {
  // Opening the file in the panel can have moved focus there already.
  if (
    element instanceof HTMLElement &&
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
function passFindToCode(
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

/** Opens a file link where the user chose: in a dialog over the chat, or in the side panel. */
export function openFileLinkFromChat(
  threadRef: ScopedThreadRef,
  relativePath: string,
  line: number | undefined,
): void {
  const panels = useRightPanelStore.getState();
  if (
    getClientSettings().fileLinkOpenTarget === "panel" ||
    relativePath === "." ||
    /[\\/]$/.test(relativePath)
  ) {
    panels.openFile(threadRef, relativePath, line);
    return;
  }
  // A side chat's links open over the thread whose panel holds it.
  const hostRef = rightPanelHostRef(threadRef);
  // An earlier link may still be looking up its file; the newer click wins.
  panels.markUserAction(hostRef);
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: scopedThreadKey(hostRef),
    value: { relativePath, line, revealRequestId: ++lastRevealRequestId },
  });
}

function didUserOpenRightPanel(
  state: ReturnType<typeof useRightPanelStore.getState>,
  previous: ReturnType<typeof useRightPanelStore.getState>,
  threadKey: string,
): boolean {
  const changed = (
    field: "byThreadKey" | "userActionRevisionByThreadKey" | "closeRevisionByThreadKey",
  ) => state[field][threadKey] !== previous[field][threadKey];
  return (
    Boolean(state.byThreadKey[threadKey]?.isOpen) &&
    changed("byThreadKey") &&
    changed("userActionRevisionByThreadKey") &&
    !changed("closeRevisionByThreadKey")
  );
}

// Anything the dialog's content opens in the side panel (a folder, a diff, a browser tab) would
// land behind the dialog, so the dialog gives way to it.
useRightPanelStore.subscribe((state, previous) => {
  const threadKey = appAtomRegistry.get(filePreviewDialogAtom)?.threadKey;
  if (threadKey !== undefined && didUserOpenRightPanel(state, previous, threadKey)) {
    closeThreadOverlay(filePreviewDialogAtom);
  }
});

export function FilePreviewDialogHost(props: {
  readonly threadRef: ScopedThreadRef;
  /** Shown without the thread's side panel, as in a workflow run, so the panel needs its page. */
  readonly panelOnThreadPage: boolean;
  readonly workspaceRoot: string | undefined;
  readonly projectName: string | null;
  readonly projectId: ProjectId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly workspaceMutationId: string | null;
}) {
  const { threadRef, workspaceRoot, projectName, panelOnThreadPage } = props;
  const { environmentId, threadId } = threadRef;
  const file = useThreadOverlay(filePreviewDialogAtom, scopedThreadKey(threadRef));
  const open = file !== null && workspaceRoot !== undefined && projectName !== null;
  const doc = useOwnerWindow().document;
  const [opener, setOpener] = useState(() => readOpener(doc));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpener(readOpener(doc));
  }
  const navigate = useNavigate();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to panel opens for an embedded thread whose side panel lives on its full page
  useEffect(() => {
    if (!panelOnThreadPage) return;
    const targetRef = scopeThreadRef(environmentId, threadId);
    const targetKey = scopedThreadKey(targetRef);
    return useRightPanelStore.subscribe((state, previous) => {
      if (didUserOpenRightPanel(state, previous, targetKey)) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(targetRef),
        });
      }
    });
  }, [environmentId, navigate, panelOnThreadPage, threadId]);
  const openPanelFile = (relativePath: string, line?: number) => {
    useRightPanelStore.getState().openFile(threadRef, relativePath, line);
  };
  const openInPanel = (relativePath: string, line: number | undefined) => {
    // The panel remembers its own Markdown view; keep the one being read.
    if (line === undefined && isMarkdownPreviewFile(relativePath)) {
      writeLocalStorageValue(
        RENDER_MARKDOWN_STORAGE_KEY,
        readLocalStorageValue(RENDER_MARKDOWN_IN_DIALOG_STORAGE_KEY, true, Schema.Boolean),
        false,
        Schema.Boolean,
      );
    }
    openPanelFile(relativePath, line);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        // An Escape used in the code's search box closed the search. The code text marks every
        // Escape as used, even with nothing to close, so that alone must not keep the file open.
        const [source = null] = eventDetails.event.composedPath();
        const inSearch = isElementOfAnyWindow(source) && source.closest("[data-search-panel]");
        if (eventDetails.reason === "escape-key" && eventDetails.event.defaultPrevented && inSearch)
          return eventDetails.cancel();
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
              <Button
                variant="ghost"
                size="xs"
                onClick={() => openInPanel(file.relativePath, file.line)}
              >
                <PanelRightIcon />
                <T>Open in panel</T>
              </Button>
            </div>
            <FileLinkOpenerContext value={openFileLinkFromChat}>
              <Suspense fallback={null}>
                <FilePreviewPanel
                  dialog
                  environmentId={threadRef.environmentId}
                  cwd={workspaceRoot}
                  projectName={projectName}
                  projectId={props.projectId}
                  threadRef={threadRef}
                  composerDraftTarget={props.composerDraftTarget}
                  keybindings={props.keybindings}
                  availableEditors={props.availableEditors}
                  openInShortcutEnabled
                  relativePath={file.relativePath}
                  revealLine={file.line ?? null}
                  revealRequestId={file.revealRequestId}
                  onOpenFile={(path) => openFileLinkFromChat(threadRef, path, undefined)}
                  onNavigateFolder={(path) => openPanelFile(path || ".")}
                  folderTrail={undefined}
                  onPendingChange={props.onPendingChange}
                  selectedFilePending={props.pendingSurfaceIds.has(`file:${file.relativePath}`)}
                  workspaceMutationId={props.workspaceMutationId}
                />
              </Suspense>
            </FileLinkOpenerContext>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
