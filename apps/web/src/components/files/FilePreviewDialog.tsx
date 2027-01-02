import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EditorId,
  ProjectId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T } from "gt-react";
import { PanelRightIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  Suspense,
  useState,
} from "react";

import type { DraftId } from "../../composerDraftStore";
import { readLocalStorageValue, writeLocalStorageValue } from "../../hooks/useLocalStorage";
import { getClientSettings } from "../../hooks/useSettings";
import { type ThreadWorkspace, useThreadFilesMutationId } from "../../hooks/useWorkspaceRevision";
import { resolveShortcutCommand } from "../../keybindings";
import { lazyPanel } from "../../lib/lazyPanel";
import {
  isElementOfAnyWindow,
  isHTMLElementOfAnyWindow,
  useOwnerWindow,
} from "../../lib/ownerWindow";
import { FILE_PREVIEW_DIALOG_ID } from "../../lib/previewFocus";
import { isMacPlatform } from "../../lib/utils";
import { selectIsPoppedOutForRef, usePopoutStore } from "../../popout/popoutStore";
import {
  nextFileRevealRequestId,
  rightPanelHostRef,
  useRightPanelStore,
} from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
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
  // In its own window the panel opens them itself: the dialog would appear behind it.
  if (
    hostRef !== threadRef &&
    selectIsPoppedOutForRef(usePopoutStore.getState(), "right-panel", hostRef)
  ) {
    panels.openFile(threadRef, relativePath, line);
    return;
  }
  // An earlier link may still be looking up its file; the newer click wins.
  panels.markUserAction(hostRef);
  appAtomRegistry.set(filePreviewDialogAtom, {
    threadKey: scopedThreadKey(hostRef),
    value: { relativePath, line, revealRequestId: nextFileRevealRequestId() },
  });
}

/** For an action that moves the cursor to the message box, which the open dialog would hide. */
export function dismissFilePreviewDialog(): void {
  const threadKey = appAtomRegistry.get(filePreviewDialogAtom)?.threadKey;
  const threadRef = threadKey === undefined ? null : parseScopedThreadKey(threadKey);
  if (threadRef === null) return;
  // A link clicked in the dialog may still be looking up its file; it must not reopen this.
  useRightPanelStore.getState().markUserAction(threadRef);
  closeThreadOverlay(filePreviewDialogAtom);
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

/** Reads the mutation id itself, so a finished tool renders the open file and not the chat view. */
function DialogFilePanel({
  workspace,
  filesHead,
  ...props
}: Omit<ComponentProps<typeof FilePreviewPanel>, "dialog" | "workspaceMutationId"> & {
  readonly workspace: ThreadWorkspace;
  readonly filesHead: string | null;
}) {
  return (
    <FilePreviewPanel
      {...props}
      dialog
      workspaceMutationId={useThreadFilesMutationId(workspace.detailRef, filesHead)}
    />
  );
}

export function FilePreviewDialogHost(props: {
  readonly threadRef: ScopedThreadRef;
  readonly workspaceRoot: string | undefined;
  readonly projectName: string | null;
  readonly projectId: ProjectId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly availableEditors: ReadonlyArray<EditorId>;
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  readonly workspace: ThreadWorkspace;
  readonly filesHead: string | null;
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
    // An updater: the compiler would cache the first opener and return focus to it every time.
    if (open) setOpener(() => readOpener(doc));
  }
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
                <DialogFilePanel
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
                  onSettleReveal={(relativePath, revealRequestId) =>
                    settleDialogFileReveal(threadKey, relativePath, revealRequestId)
                  }
                  onOpenFile={(path) => openFileLinkFromChat(threadRef, path, undefined)}
                  onNavigateFolder={(path) => openPanelFile(path || ".")}
                  folderTrail={undefined}
                  onPendingChange={props.onPendingChange}
                  selectedFilePending={props.pendingSurfaceIds.has(`file:${file.relativePath}`)}
                  workspace={props.workspace}
                  filesHead={props.filesHead}
                />
              </Suspense>
            </FileLinkOpenerContext>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
