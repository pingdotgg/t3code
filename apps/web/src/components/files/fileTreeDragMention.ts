import {
  COMPOSER_MENTION_DRAG_TYPE,
  composerMentionFromTreePath,
} from "~/components/chat/composerMentionDrag";

interface FileTreeDragTransfer {
  setData(format: string, data: string): void;
}

export interface FileTreeDragStartEvent {
  readonly dataTransfer: FileTreeDragTransfer | null;
  composedPath(): ReadonlyArray<unknown>;
}

export interface FileTreeDragMentionHost {
  /** The path a dragged row mentions; defaults to the tree path itself. */
  mentionPath?(treePath: string): string;
}

interface FileTreeDrag {
  /** Tree paths of the dragged rows; folders end in a slash. */
  readonly paths: ReadonlyArray<string>;
  readonly mention: string;
}

export interface FileTreeDragMentionController {
  /** Marks the dragged rows until `handleDragEnd`; null when the drag did not start on a row. */
  beginDrag(event: Pick<FileTreeDragStartEvent, "composedPath">): FileTreeDrag | null;
  isDragInProgress(): boolean;
  handleSelectionChange(selectedPaths: ReadonlyArray<string>): void;
  handleDragStart(event: FileTreeDragStartEvent): void;
  handleDragEnd(deselect: (treePath: string) => void): void;
}

const itemPathOf = (node: unknown): string | null => {
  if (typeof node !== "object" || node === null) {
    return null;
  }
  const element = node as { getAttribute?: (name: string) => string | null };
  return typeof element.getAttribute === "function" ? element.getAttribute("data-item-path") : null;
};

export function createFileTreeDragMentionController(
  host: FileTreeDragMentionHost,
): FileTreeDragMentionController {
  let selection: ReadonlyArray<string> = [];
  let draggedPaths: ReadonlyArray<string> = [];
  const beginDrag = (event: Pick<FileTreeDragStartEvent, "composedPath">): FileTreeDrag | null => {
    // Require a tree-row origin; text/plain fallback would misclassify selected panel text as a mention.
    let itemPath: string | null = null;
    for (const node of event.composedPath()) {
      itemPath = itemPathOf(node);
      if (itemPath !== null) {
        break;
      }
    }
    if (itemPath === null) {
      return null;
    }
    const paths = selection.includes(itemPath) ? selection : [itemPath];
    const mentions = paths
      .map((path) => {
        const treePath = path.replace(/\/+$/, "");
        return composerMentionFromTreePath(
          treePath && host.mentionPath ? host.mentionPath(treePath) : path,
        );
      })
      .filter((mention): mention is string => mention !== null);
    if (mentions.length === 0) {
      return null;
    }
    draggedPaths = paths;
    return { paths, mention: mentions.join(" ") };
  };
  return {
    isDragInProgress: () => draggedPaths.length > 0,
    handleSelectionChange(selectedPaths) {
      selection = selectedPaths;
    },
    beginDrag,
    handleDragStart(event) {
      if (event.dataTransfer === null) {
        return;
      }
      const drag = beginDrag(event);
      if (drag === null) {
        return;
      }
      event.dataTransfer.setData(COMPOSER_MENTION_DRAG_TYPE, drag.mention);
    },
    handleDragEnd(deselect) {
      if (draggedPaths.length === 0) {
        return;
      }
      for (const path of draggedPaths) {
        deselect(path);
      }
      draggedPaths = [];
    },
  };
}
