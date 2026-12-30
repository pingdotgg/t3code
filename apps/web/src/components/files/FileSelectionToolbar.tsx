import type { EditorSelection } from "@pierre/diffs/edit";
import { useGT } from "gt-react";
import { MessageCircleIcon, QuoteIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  type SelectionRelease,
} from "~/lib/selectionActions";

import { dismissChatOverlaysIn } from "../chat/dismissChatOverlaysIn";
import { Button } from "../ui/button";
import { usePortalContainer } from "../ui/portal-container";

export interface FileLineSelectionRange {
  readonly startLine: number;
  readonly endLine: number;
}

export type FileSelectionPlacement = Pick<
  Parameters<typeof resolveSelectionToolbarPosition>[0],
  "bounds" | "selection" | "anchorLeft"
>;

export interface ResolvedFileSelection {
  readonly range: FileLineSelectionRange;
  readonly placement: FileSelectionPlacement;
}

/** Whether any Pierre editor selection covers a non-empty character span. */
export function hasNonCollapsedEditorSelection(
  selections: ReadonlyArray<Pick<EditorSelection, "start" | "end">> | undefined,
): boolean {
  return (
    selections?.some(
      (selection) =>
        selection.start.line !== selection.end.line ||
        selection.start.character !== selection.end.character,
    ) ?? false
  );
}

/** Converts non-collapsed Pierre editor selections into a 1-based inclusive line span. */
export function resolveEditorSelectedLineRange(
  selections: ReadonlyArray<Pick<EditorSelection, "start" | "end">> | undefined,
  lineCount: number,
): FileLineSelectionRange | null {
  if (!selections || selections.length === 0 || lineCount <= 0) return null;
  let minLine = Number.POSITIVE_INFINITY;
  let maxLine = 0;

  for (const selection of selections) {
    const startIsAfter =
      selection.start.line > selection.end.line ||
      (selection.start.line === selection.end.line &&
        selection.start.character > selection.end.character);
    const start = startIsAfter ? selection.end : selection.start;
    const end = startIsAfter ? selection.start : selection.end;
    if (start.line === end.line && start.character === end.character) continue;

    const startLine = Math.max(1, Math.min(lineCount, start.line + 1));
    // A range ending at column 0 of a later line covers through the previous line's break.
    const rawEndLine = end.line > start.line && end.character === 0 ? end.line : end.line + 1;
    const endLine = Math.max(startLine, Math.min(lineCount, rawEndLine));
    minLine = Math.min(minLine, startLine);
    maxLine = Math.max(maxLine, endLine);
  }

  return maxLine >= minLine ? { startLine: minLine, endLine: maxLine } : null;
}

export function resolveVisibleSelectionPlacement(
  bounds: DOMRect,
  rects: ReadonlyArray<DOMRect>,
): FileSelectionPlacement | null {
  const visible = rects.filter(
    (rect) => (rect.width > 0 || rect.height > 0) && isSelectionRectVisible(rect, [bounds]),
  );
  if (visible.length === 0) return null;
  return {
    bounds,
    selection: {
      top: Math.min(...visible.map((rect) => rect.top)),
      bottom: Math.max(...visible.map((rect) => rect.bottom)),
    },
    anchorLeft: Math.max(bounds.left, Math.min(...visible.map((rect) => rect.left))),
  };
}

export function resolveMountedLineSelectionPlacement(
  shadowRoot: ShadowRoot,
  bounds: DOMRect,
  range: FileLineSelectionRange,
): FileSelectionPlacement | null {
  const lineRects: DOMRect[] = [];
  for (const row of shadowRoot.querySelectorAll<HTMLElement>("[data-line]")) {
    const lineNumber = Number(row.dataset.line);
    if (lineNumber >= range.startLine && lineNumber <= range.endLine) {
      lineRects.push(row.getBoundingClientRect());
    }
  }
  return resolveVisibleSelectionPlacement(bounds, lineRects);
}

interface ActiveFileSelection {
  readonly container: HTMLElement;
  readonly resetKey: string | number | undefined;
  readonly value: ResolvedFileSelection;
  readonly release: SelectionRelease | null;
}

export function FileSelectionToolbar({
  container,
  disabled = false,
  resetKey,
  watchKeyboard = false,
  toolbarElementRef,
  resolveSelection,
  onQuote,
  onComment,
}: {
  readonly container: HTMLElement | null;
  readonly disabled?: boolean;
  readonly resetKey?: string | number;
  readonly watchKeyboard?: boolean;
  readonly toolbarElementRef?: RefObject<HTMLDivElement | null>;
  readonly resolveSelection: () => ResolvedFileSelection | null;
  readonly onQuote: (range: FileLineSelectionRange) => void;
  readonly onComment?: (range: FileLineSelectionRange) => void;
}) {
  const [activeSelection, setActiveSelection] = useState<ActiveFileSelection | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();

  const isStale =
    activeSelection !== null &&
    (disabled ||
      container === null ||
      activeSelection.container !== container ||
      activeSelection.resetKey !== resetKey);
  if (isStale) {
    setActiveSelection(null);
  }
  const selection = isStale ? null : (activeSelection?.value ?? null);
  const release = activeSelection?.release ?? null;

  const readSelection = useEffectEvent(() => resolveSelection());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and places it beside the selection before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      release,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes pointer, scroll, keyboard, and selection events on the file surface DOM
  useEffect(() => {
    if (!container || disabled) return;
    const clear = () => setActiveSelection(null);
    const update = (release: SelectionRelease | null) => {
      const next = readSelection();
      setActiveSelection((current) =>
        next
          ? // A key pressed after a drag leaves the cursor where the drag let go.
            { container, resetKey, value: next, release: release ?? current?.release ?? null }
          : null,
      );
    };
    const actions = observeSelectionActions({
      element: container,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;

    // Pierre's editable surface handles Shift+Arrow, Select All, and Escape internally without firing selectionchange.
    const onKeySelection = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (toolbarRef.current?.contains(event.target as Node)) return;
      if (event.key === "Escape") {
        actions.cancel();
        clear();
        return;
      }
      actions.selectionChanged();
    };
    if (watchKeyboard) {
      container.addEventListener("keydown", onKeySelection);
      container.addEventListener("keyup", onKeySelection);
    }
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      if (watchKeyboard) {
        container.removeEventListener("keydown", onKeySelection);
        container.removeEventListener("keyup", onKeySelection);
      }
      actions.dispose();
      actionsRef.current = null;
    };
  }, [container, disabled, resetKey, view, watchKeyboard]);

  if (!selection || disabled) return null;

  const dismiss = () => {
    actionsRef.current?.cancel();
    setActiveSelection(null);
  };

  const setToolbarRef = (node: HTMLDivElement | null) => {
    toolbarRef.current = node;
    if (toolbarElementRef) toolbarElementRef.current = node;
  };

  const handleQuote = () => {
    // A keystroke can change the selection before the pending refresh replaces this snapshot.
    const range = resolveSelection()?.range;
    dismiss();
    if (!range) return;
    onQuote(range);
    dismissChatOverlaysIn(view);
  };

  const handleComment = () => {
    const range = resolveSelection()?.range;
    dismiss();
    if (range) onComment?.(range);
  };

  return createPortal(
    <div
      ref={setToolbarRef}
      role="toolbar"
      aria-label={gt`Selection actions`}
      data-file-selection-toolbar=""
      className="fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-label={gt`Quote selection in composer`}
        onClick={handleQuote}
      >
        <QuoteIcon aria-hidden="true" />
        {gt({ context: "verb, quotes selected code into the prompt" })`Quote`}
      </Button>
      {onComment ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={gt`Comment on selection`}
          onClick={handleComment}
        >
          <MessageCircleIcon aria-hidden="true" />
          {gt({ context: "verb, adds a comment on selected code" })`Comment`}
        </Button>
      ) : null}
    </div>,
    portalContainer ?? view.document.body,
  );
}
