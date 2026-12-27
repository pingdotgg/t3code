// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { type DraggedReference, takeDraggedFile } from "./referenceDrag";

interface WorkspaceFileDragEvent {
  readonly dataTransfer: {
    readonly types: ReadonlyArray<string>;
    readonly files: Iterable<File>;
    readonly items?: Iterable<{
      readonly kind: string;
      readonly type?: string;
      getAsFile(): File | null;
      webkitGetAsEntry(): { readonly isDirectory: boolean } | null;
    }>;
    dropEffect: string;
  };
  readonly relatedTarget: EventTarget | null;
  readonly currentTarget: {
    contains(target: Node | null): boolean;
  };
  preventDefault(): void;
}

interface WorkspaceFileDropHost {
  setDragActive(active: boolean): void;
  addFiles(files: File[]): void;
  addFolders(folders: File[]): void;
  /** Takes a file dragged from the app itself, which is otherwise attached like any other. */
  addReference?: (reference: DraggedReference) => void;
  onUnreadyImages?: (count: number) => void;
}

function isFileDrag(event: WorkspaceFileDragEvent): boolean {
  return event.dataTransfer.types.includes("Files");
}

function movedWithinDropTarget(event: WorkspaceFileDragEvent): boolean {
  return event.relatedTarget !== null && event.currentTarget.contains(event.relatedTarget as Node);
}

export function splitTransferredFiles(
  dataTransfer: Pick<WorkspaceFileDragEvent["dataTransfer"], "files" | "items">,
): {
  files: File[];
  folders: File[];
  /** Image items with no file yet, as Chromium offers a Universal Clipboard photo still on its way. */
  unreadyImages: number;
} {
  if (dataTransfer.items === undefined)
    return { files: Array.from(dataTransfer.files), folders: [], unreadyImages: 0 };

  const files: File[] = [];
  const folders: File[] = [];
  let unreadyImages = 0;
  for (const item of dataTransfer.items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file === null) {
      if (item.type?.toLowerCase().startsWith("image/")) unreadyImages += 1;
      continue;
    }
    if (item.webkitGetAsEntry()?.isDirectory === true) {
      folders.push(file);
    } else {
      files.push(file);
    }
  }
  return { files, folders, unreadyImages };
}

export function makeWorkspaceFileDropHandlers(host: WorkspaceFileDropHost) {
  return {
    onDragEnter(event: WorkspaceFileDragEvent) {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      if (movedWithinDropTarget(event)) return;
      host.setDragActive(true);
    },
    onDragOver(event: WorkspaceFileDragEvent) {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      host.setDragActive(true);
    },
    onDragLeave(event: WorkspaceFileDragEvent) {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      if (movedWithinDropTarget(event)) return;
      host.setDragActive(false);
    },
    onDrop(event: WorkspaceFileDragEvent) {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      host.setDragActive(false);
      const { files, folders, unreadyImages } = splitTransferredFiles(event.dataTransfer);
      const dragged = takeDraggedFile([...files, ...folders]);
      if (dragged !== null && host.addReference) {
        host.addReference(dragged);
        return;
      }
      if (files.length > 0) host.addFiles(files);
      if (folders.length > 0) host.addFolders(folders);
      if (unreadyImages > 0) host.onUnreadyImages?.(unreadyImages);
    },
  };
}
