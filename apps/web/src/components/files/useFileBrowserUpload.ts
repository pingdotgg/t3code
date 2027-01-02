import type { useFileTree } from "@pierre/trees/react";
import type { WorkspaceUploadSettledSummary } from "@t3tools/client-runtime/state/workspace-uploads";
import type { EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { type RefObject, useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import type { FileTreeDragMentionController } from "./fileTreeDragMention";
import { writeExpandedDirectories } from "./fileTreeExpansion";
import {
  candidatesFromFileList,
  makeExternalUploadDropHandlers,
  syncTreeDropTargetHighlight,
} from "./fileTreeUploadDrop";
import { getProjectFileQueryAtom, getUnsavedProjectFile } from "./projectFilesQueryState";
import { type WorkspaceFileUploadHandle, useWorkspaceFileUpload } from "./useWorkspaceFileUpload";

const DROP_HOVER_EXPAND_DELAY_MS = 600;

type FileTreeModel = ReturnType<typeof useFileTree>["model"];

function expandCollapsedDirectory(model: FileTreeModel, targetDirectory: string): boolean {
  const item = model.getItem(`${targetDirectory}/`);
  if (
    !item ||
    !("isDirectory" in item) ||
    !item.isDirectory() ||
    !("isExpanded" in item) ||
    item.isExpanded() ||
    !("expand" in item)
  ) {
    return false;
  }
  item.expand();
  return true;
}

export function useFileBrowserUpload(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly hostFolder: boolean;
  readonly selectedPath: string | null;
  readonly query: string;
  readonly entryKinds: ReadonlyMap<string, ProjectEntry["kind"]>;
  readonly model: FileTreeModel;
  readonly panelRef: RefObject<HTMLDivElement | null>;
  readonly ownerWindow: Window;
  readonly expandedPathsRef: RefObject<Set<string>>;
  readonly uploadedExpandedPathsRef: RefObject<Set<string>>;
  readonly expansionRoot: string;
  readonly load: (directoryPath: string, refresh?: boolean) => Promise<void>;
  readonly refreshDirectories: () => void;
  readonly refreshSearch: () => void;
  readonly onRefreshSelectedFile?: (() => void) | undefined;
  readonly dragMention: FileTreeDragMentionController;
  readonly sharedUpload?: WorkspaceFileUploadHandle | undefined;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const pendingUploadDirectoryRef = useRef("");
  const [dropTargetDirectory, setDropTargetDirectory] = useState<string | null>(null);

  const handleUploadSettled = useStableCallback((summary: WorkspaceUploadSettledSummary) => {
    input.refreshDirectories();
    if (input.query.trim()) input.refreshSearch();
    let expandedAny = false;
    for (const directory of summary.targetDirectories) {
      if (!directory) continue;
      const segments = directory.split("/").filter(Boolean);
      let ancestor = "";
      for (const segment of segments) {
        ancestor = ancestor ? `${ancestor}/${segment}` : segment;
        const folderTreePath = `${ancestor}/`;
        input.uploadedExpandedPathsRef.current.add(folderTreePath);
        input.expandedPathsRef.current.add(folderTreePath);
        expandedAny = true;
        void input.load(ancestor, true);
        const item = input.model.getItem(folderTreePath);
        if (item && "expand" in item && !item.isExpanded()) item.expand();
      }
    }
    if (expandedAny) {
      writeExpandedDirectories(input.expansionRoot, [
        ...input.expandedPathsRef.current,
        ...input.uploadedExpandedPathsRef.current,
      ]);
    }
    if (!input.hostFolder && input.sharedUpload === undefined) {
      for (const overwrittenPath of summary.overwrittenPaths) {
        if (getUnsavedProjectFile(input.environmentId, input.cwd, overwrittenPath) !== null) {
          continue;
        }
        appAtomRegistry.refresh(
          getProjectFileQueryAtom(input.environmentId, input.cwd, overwrittenPath),
        );
        if (input.selectedPath === overwrittenPath) input.onRefreshSelectedFile?.();
      }
    }
  });

  const localUpload = useWorkspaceFileUpload({
    environmentId: input.environmentId,
    cwd: input.cwd,
    hostFolder: input.hostFolder || input.sharedUpload !== undefined,
    onBatchSettled: handleUploadSettled,
  });
  const upload = input.sharedUpload ?? localUpload;
  const ownsOverlays = input.sharedUpload === undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes tree refresh and folder expansion to uploads initiated from sibling file surfaces
  useEffect(() => {
    if (!input.sharedUpload) return;
    return input.sharedUpload.subscribeSettled(handleUploadSettled);
  }, [handleUploadSettled, input.sharedUpload]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reflects the active external drag drop target onto the imperative Pierre shadow-DOM row
  useEffect(() => {
    const sync = () => syncTreeDropTargetHighlight(input.panelRef.current, dropTargetDirectory);
    sync();
    if (dropTargetDirectory === null) return;
    return input.model.subscribe(() => queueMicrotask(sync));
  }, [dropTargetDirectory, input.model, input.panelRef]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules a hover-dwell timer to auto-expand a collapsed folder during external file drags
  useEffect(() => {
    if (!dropTargetDirectory) return;
    const item = input.model.getItem(`${dropTargetDirectory}/`);
    if (
      !item ||
      !("isDirectory" in item) ||
      !item.isDirectory() ||
      !("isExpanded" in item) ||
      item.isExpanded()
    ) {
      return;
    }
    const timerId = input.ownerWindow.setTimeout(() => {
      if (expandCollapsedDirectory(input.model, dropTargetDirectory)) {
        queueMicrotask(() => {
          syncTreeDropTargetHighlight(input.panelRef.current, dropTargetDirectory);
        });
      }
    }, DROP_HOVER_EXPAND_DELAY_MS);
    return () => {
      input.ownerWindow.clearTimeout(timerId);
    };
  }, [dropTargetDirectory, input.model, input.ownerWindow, input.panelRef]);

  const openFilePicker = useStableCallback((targetDirectory: string) => {
    pendingUploadDirectoryRef.current = targetDirectory;
    fileInputRef.current?.click();
  });

  const openFolderPicker = useStableCallback((targetDirectory: string) => {
    pendingUploadDirectoryRef.current = targetDirectory;
    folderInputRef.current?.click();
  });

  const openDestinationPicker = useStableCallback((targetDirectory: string) => {
    upload.openDestinationPicker(targetDirectory);
  });

  const handleFilesPicked = useStableCallback((files: ReadonlyArray<File>) => {
    upload.enqueueCandidates(candidatesFromFileList(files), pendingUploadDirectoryRef.current);
  });

  const externalDropHandlers = makeExternalUploadDropHandlers({
    canUpload: upload.canWriteFiles,
    isInternalDragInProgress: () => input.dragMention.isDragInProgress(),
    entryKinds: input.entryKinds,
    dropTargetDirectory,
    setDropTargetDirectory,
    beginDrop: upload.beginDrop,
  });

  return {
    upload,
    ownsOverlays,
    fileInputRef,
    folderInputRef,
    dropTargetDirectory,
    openFilePicker,
    openFolderPicker,
    openDestinationPicker,
    handleFilesPicked,
    externalDropHandlers,
  };
}
