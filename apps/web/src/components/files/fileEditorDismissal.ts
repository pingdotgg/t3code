import { isElementOfAnyWindow } from "../../lib/ownerWindow";

interface FileEditorDismissalOptions {
  root: HTMLElement;
  editor: {
    setSelections: (selections: []) => void;
  };
  isBlocked: () => boolean;
  isIgnoredTarget?: (event: PointerEvent) => boolean;
  onDismiss: () => void;
}

/**
 * An Escape that closed the code's search box must not also close the dialog or sheet around it.
 * The code text marks every Escape as used, even with nothing to close, so that alone is not enough.
 */
export function isCodeSearchEscape(event: Event): boolean {
  const [source = null] = event.composedPath();
  return (
    event.defaultPrevented &&
    isElementOfAnyWindow(source) &&
    source.closest("[data-search-panel]") !== null
  );
}

export function clearFileEditorNativeSelection(root: HTMLElement | null): void {
  const selection = root?.ownerDocument.getSelection();
  if (!root || !selection || selection.rangeCount === 0) return;
  const shadowRoot = root.querySelector("diffs-container")?.shadowRoot;
  let node: Node | undefined;
  try {
    node = shadowRoot
      ? selection.getComposedRanges({ shadowRoots: [shadowRoot] })[0]?.startContainer
      : (selection.anchorNode ?? undefined);
  } catch {
    node = selection.anchorNode ?? undefined;
  }
  if (node && (root.contains(node) || shadowRoot?.contains(node))) selection.removeAllRanges();
}

function dismissFileEditorInteraction({
  root,
  editor,
  onDismiss,
}: Pick<FileEditorDismissalOptions, "root" | "editor" | "onDismiss">): void {
  onDismiss();
  editor.setSelections([]);

  const file = root.querySelector<HTMLElement>("diffs-container");
  const activeElement = file?.shadowRoot?.activeElement;
  if (activeElement instanceof HTMLElement) {
    activeElement.blur();
  }
  // Pierre moves its own caret on Shift+Arrow, so a stale native caret would swallow the next click's selectionchange.
  clearFileEditorNativeSelection(root);
}

function isFileEditorFocused(root: HTMLElement): boolean {
  const file = root.querySelector<HTMLElement>("diffs-container");
  return file?.shadowRoot?.activeElement?.hasAttribute("data-content") === true;
}

export function installFileEditorDismissal({
  root,
  editor,
  isBlocked,
  isIgnoredTarget,
  onDismiss,
}: FileEditorDismissalOptions): () => void {
  const handlePointerDown = (event: PointerEvent) => {
    if (isBlocked() || event.composedPath().includes(root) || isIgnoredTarget?.(event)) return;
    dismissFileEditorInteraction({ root, editor, onDismiss });
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isBlocked() || !isFileEditorFocused(root)) return;
    event.stopImmediatePropagation();
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    dismissFileEditorInteraction({ root, editor, onDismiss });
    // The blur leaves focus on the page, where the file dialog hears no keys.
    root.closest<HTMLElement>('[data-slot="dialog-popup"]')?.focus({ preventScroll: true });
  };

  // The editor's own document: a thread pop-out is another one.
  const doc = root.ownerDocument;
  doc.addEventListener("pointerdown", handlePointerDown, true);
  doc.addEventListener("keydown", handleKeyDown, true);
  return () => {
    doc.removeEventListener("pointerdown", handlePointerDown, true);
    doc.removeEventListener("keydown", handleKeyDown, true);
  };
}
