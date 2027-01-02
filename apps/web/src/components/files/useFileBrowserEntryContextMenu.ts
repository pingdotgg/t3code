import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { ContextMenuSource, EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { msg, useGT } from "gt-react";
import { type MouseEvent as ReactMouseEvent, type RefObject, useRef } from "react";

import { toastManager } from "~/components/ui/toast";
import { useComposerHandleContext, type ComposerHandleRef } from "~/composerHandleContext";
import { showContextMenuFallback } from "~/contextMenuFallback";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { useFileContextMenu, type FileContextMenuAction } from "~/fileContextMenu";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";

import { joinHostPath } from "./filePath";
import { dismissFilePreviewDialog } from "./FilePreviewDialog";
import { isMarkdownPreviewFile } from "./filePreviewMode";
import { useFileCopy } from "./useFileCopy";
import { useFileDownload } from "./useFileDownload";

interface ContextMenuPointerSnapshot {
  readonly x: number;
  readonly y: number;
  readonly at: number;
  readonly source: ContextMenuSource;
}

async function handleEntryContextMenuSelection(input: {
  readonly clicked: string;
  readonly cwd: string;
  readonly relativePath: string;
  readonly panelPath: string;
  readonly mention: string;
  readonly composer: NonNullable<ComposerHandleRef>["current"] | undefined;
  readonly downloadPaths: readonly string[];
  readonly downloadFile: ReturnType<typeof useFileDownload>;
  readonly copyFile: ReturnType<typeof useFileCopy>;
  readonly onOpenFilePreview?: ((relativePath: string) => void) | undefined;
  readonly onUploadFiles: (targetDirectory: string) => void;
  readonly onUploadFolder: (targetDirectory: string) => void;
  readonly onUploadToFolder?: ((targetDirectory: string) => void) | undefined;
}): Promise<void> {
  const { clicked, cwd, relativePath, panelPath, mention } = input;
  if (clicked === "open-preview") return input.onOpenFilePreview?.(panelPath);
  if (clicked === "upload-files") return input.onUploadFiles(relativePath);
  if (clicked === "upload-folder") return input.onUploadFolder(relativePath);
  if (clicked === "upload-to-folder") return input.onUploadToFolder?.(relativePath);
  if (clicked === "download") return void input.downloadFile?.(cwd, input.downloadPaths);
  if (clicked === "copy-file") return input.copyFile?.(cwd, panelPath);
  if (clicked === "copy-path" || clicked === "copy-mention") {
    const copyingPath = clicked === "copy-path";
    try {
      await writeTextToClipboard(copyingPath ? joinHostPath(cwd, relativePath) : mention);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: copyingPath ? m(msg("Failed to copy path")) : m(msg("Failed to copy mention")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      });
    }
    return;
  }
  if (clicked === "add-to-chat") {
    if (!input.composer) {
      toastManager.add({
        type: "error",
        title: m(msg("Unable to add to chat")),
        description: m(msg("Open a chat for this project and try again.")),
      });
      return;
    }
    const inserted = input.composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
    if (!inserted) {
      toastManager.add({
        type: "error",
        title: m(msg("Unable to add to chat")),
        description: m(msg("The chat isn't ready to accept input right now.")),
      });
      return;
    }
    dismissFilePreviewDialog();
  }
}

export function useFileBrowserEntryContextMenu(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly hostFolder: boolean;
  readonly canWriteFiles: boolean;
  readonly entryKinds: ReadonlyMap<string, ProjectEntry["kind"]>;
  readonly onOpenFilePreview?: ((relativePath: string) => void) | undefined;
  readonly onUploadFiles: (targetDirectory: string) => void;
  readonly onUploadFolder: (targetDirectory: string) => void;
  readonly onUploadToFolder?: ((targetDirectory: string) => void) | undefined;
  readonly selectedFilesRef: RefObject<readonly string[]>;
}) {
  const gt = useGT();
  const composerRef = useComposerHandleContext();
  const fileContextMenu = useFileContextMenu(input.environmentId);
  const downloadFile = useFileDownload(input.environmentId);
  const copyFile = useFileCopy(input.environmentId);
  const pointerRef = useRef<ContextMenuPointerSnapshot | null>(null);

  const captureContextMenuPointer = useStableCallback((event: ReactMouseEvent<HTMLElement>) => {
    pointerRef.current = {
      x: event.clientX,
      y: event.clientY,
      at: event.timeStamp,
      source: contextMenuSourceOf(event),
    };
  });

  const showEntryContextMenu = useStableCallback(
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => {
      const api = readLocalApi();
      if (!api) return context.close();
      const relativePath = item.path.replace(/\/$/, "");
      const panelPathOf = (path: string) =>
        input.hostFolder ? joinHostPath(input.cwd, path) : projectPanelPath(path);
      const panelPath = panelPathOf(relativePath);
      const mention = serializeComposerFileLink(panelPath);
      const pointer = pointerRef.current;
      const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000;
      const anchorRect = context.anchorElement.getBoundingClientRect();
      const position = pointerIsFresh
        ? { x: pointer.x, y: pointer.y }
        : { x: anchorRect.left, y: anchorRect.bottom };
      const fileTarget = {
        environmentId: input.environmentId,
        filePath: relativePath,
        workspaceRoot: input.cwd,
        isDirectory: item.kind === "directory",
      };
      const fileMenuItems = fileContextMenu.buildItems(fileTarget);
      const selectedFiles = input.selectedFilesRef.current;
      const downloadPaths = selectedFiles.includes(item.path) ? selectedFiles : [item.path];
      const count = downloadPaths.length;
      const canOpenPreview =
        input.onOpenFilePreview !== undefined &&
        input.entryKinds.get(relativePath) === "file" &&
        isMarkdownPreviewFile(relativePath);
      const hasUploadActions = input.canWriteFiles && item.kind === "directory";
      const useInRendererMenu =
        hasUploadActions &&
        typeof window !== "undefined" &&
        window.desktopBridge !== undefined &&
        window.desktopBridge.getClientPlatform() !== "darwin";
      const showMenu = useInRendererMenu ? showContextMenuFallback : api.contextMenu.show;
      // The app menu owns focus; the tree's outside-click handler would dismiss it before click.
      context.close({ restoreFocus: !pointerIsFresh });
      void settlePromise(async () => {
        const clicked = await showMenu(
          [
            ...(canOpenPreview ? [{ id: "open-preview", label: gt("Open preview") }] : []),
            ...(hasUploadActions
              ? [
                  { id: "upload-files", label: gt("Upload files…") },
                  { id: "upload-folder", label: gt("Upload folder…") },
                  ...(input.onUploadToFolder
                    ? [{ id: "upload-to-folder", label: gt("Upload to folder…") }]
                    : []),
                ]
              : []),
            ...fileMenuItems,
            ...(downloadFile && item.kind !== "directory"
              ? [
                  {
                    id: "download",
                    label:
                      count > 1
                        ? gt(
                            "{count, plural, one {Download {count} file} other {Download {count} files}}",
                            { count },
                          )
                        : gt("Download", { $context: "verb, saves a file" }),
                  },
                ]
              : []),
            ...(copyFile && item.kind !== "directory"
              ? [{ id: "copy-file", label: gt("Copy file") }]
              : []),
            { id: "copy-path", label: gt("Copy path") },
            { id: "copy-mention", label: gt("Copy mention") },
            { id: "add-to-chat", label: gt("Add to chat") },
          ],
          position,
          pointerIsFresh ? pointer.source : undefined,
        );
        if (clicked === null) return;
        if (fileMenuItems.some((entry) => entry.id === clicked) || clicked.startsWith("editor:")) {
          await fileContextMenu.activate(clicked as FileContextMenuAction, fileTarget);
          return;
        }
        await handleEntryContextMenuSelection({
          clicked,
          cwd: input.cwd,
          relativePath,
          panelPath,
          mention,
          composer: composerRef?.current,
          downloadPaths: downloadPaths.map(panelPathOf),
          downloadFile,
          copyFile,
          onOpenFilePreview: input.onOpenFilePreview,
          onUploadFiles: input.onUploadFiles,
          onUploadFolder: input.onUploadFolder,
          onUploadToFolder: input.onUploadToFolder,
        });
      }).then((result) => {
        if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
      });
    },
  );

  return { captureContextMenuPointer, showEntryContextMenu };
}
