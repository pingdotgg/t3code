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

export interface FileTreeRowDrag {
  /** Tree paths without the trailing slash directories carry. */
  readonly treePaths: ReadonlyArray<string>;
  readonly mention: string;
}

export interface FileTreeDragMentionController {
  isDragInProgress(): boolean;
  handleSelectionChange(selectedPaths: ReadonlyArray<string>): void;
  /**
   * Returns the dragged rows and their mention. With `native`, the caller replaces the HTML drag
   * with an OS file drag, so nothing is written to it and no dragend will follow.
   */
  handleDragStart(event: FileTreeDragStartEvent, native?: boolean): FileTreeRowDrag | null;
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
  return {
    isDragInProgress: () => draggedPaths.length > 0,
    handleSelectionChange(selectedPaths) {
      selection = selectedPaths;
    },
    handleDragStart(event, native = false) {
      if (event.dataTransfer === null) {
        return null;
      }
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
      const dragged = selection.includes(itemPath) ? selection : [itemPath];
      const treePaths: Array<string> = [];
      const mentions: Array<string> = [];
      for (const path of dragged) {
        const treePath = path.replace(/\/+$/, "");
        const mention = composerMentionFromTreePath(
          treePath && host.mentionPath ? host.mentionPath(treePath) : path,
        );
        if (mention !== null) {
          treePaths.push(treePath);
          mentions.push(mention);
        }
      }
      if (mentions.length === 0) {
        return null;
      }
      const mention = mentions.join(" ");
      if (!native) {
        draggedPaths = dragged;
        event.dataTransfer.setData(COMPOSER_MENTION_DRAG_TYPE, mention);
      }
      return { treePaths, mention };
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
