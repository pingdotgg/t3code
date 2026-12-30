import type { File, FileContents, FileOptions, LineAnnotation } from "@pierre/diffs";
import type { Editor, Marker } from "@pierre/diffs/edit";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";

import { isSelectionRectVisible, observeSelectionActions } from "../../lib/selectionActions.ts";
import type { SelectionPlacement } from "../../lib/selectionToolbar.ts";

import {
  COMMENT_ANNOTATION_ATTRIBUTE,
  DIFF_SURFACE_CSS,
  diffThemesFor,
  drawPierreFile,
  loadDiffs,
  onThemeSyntaxChange,
  PierreFileArgs,
  PREFERRED_HIGHLIGHTER,
  toLineRange,
} from "../../lib/pierreDiff.ts";
import { fileRows, SourceSelection } from "@t3tools/client-runtime/source-selection";
import { lineEdits, type LineEdit } from "@t3tools/shared/fileCommentRanges";
import { countLineBreaks } from "./lineBreaks.ts";
import { markLongLineNotes } from "../../lib/longLineNotes.ts";
import { keepFileScroll } from "../../lib/fileScroll.ts";

/** Marks the panel's focus target that hands focus to the editor, as apps/web's. */
export const FILE_CONTENT_FOCUS_ATTRIBUTE = "data-file-content-focus";
/** The file column holding that target and the editor. */
export const FILE_CONTENT_ATTRIBUTE = "data-file-content";

const REVEAL_ATTRIBUTE = "data-file-link-reveal";

// apps/web's FILE_LINK_REVEAL_UNSAFE_CSS: the revealed line is tinted through --diffs-line-bg,
// below the editor's selection layer, so selected text on it stays visible.
const REVEAL_CSS = `
  [${REVEAL_ATTRIBUTE}][data-line] {
    --diffs-line-bg: light-dark(
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 82%, var(--diffs-bg-selection-override, var(--diffs-selection-base))),
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 75%, var(--diffs-bg-selection-override, var(--diffs-selection-base)))
    ) !important;
  }
  [${REVEAL_ATTRIBUTE}][data-column-number] {
    background-color: light-dark(
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 75%, var(--diffs-bg-selection-number-override, var(--diffs-selection-base))),
      color-mix(in lab, var(--diffs-computed-diff-line-bg) 60%, var(--diffs-bg-selection-number-override, var(--diffs-selection-base)))
    ) !important;
    color: var(--diffs-selection-number-fg) !important;
  }
`;

/** A file line with comments under it, each named by id; render them with `fileCommentSlot`. */
export const FileCommentSlot = Schema.Struct({
  lineNumber: Schema.Number,
  ids: Schema.Array(Schema.String),
});
export type FileCommentSlot = typeof FileCommentSlot.Type;

/** Pierre's getLineAnnotationName for a file line: the slot its comments are projected into. */
export const fileCommentSlot = (lineNumber: number) => `annotation-${lineNumber}`;

// apps/web focuses a new draft's field. Pierre's gutter button takes focus as the press that
// opened the draft ends, so the field focuses itself on the next frame, after that press.
export const FocusFileCommentField = Mount.make(
  "FileCommentFocus",
  { args: {} },
  (node: HTMLElement) =>
    Effect.gen(function* () {
      const view = node.ownerDocument.defaultView;
      if (view === null) return Component.noop;
      yield* Effect.acquireRelease(
        Effect.sync(() => view.requestAnimationFrame(() => node.focus({ preventScroll: true }))),
        (frame) => Effect.sync(() => view.cancelAnimationFrame(frame)),
      );
      return Component.noop;
    }),
);

export type EditableFileOutput =
  | {
      readonly _tag: "Edited";
      readonly contents: string;
      /** Where each comment's line went, as the editor moved it with the text. */
      readonly lines: ReadonlyArray<{ readonly id: string; readonly lineNumber: number }>;
      /** The edit's changes, which move comment ranges; empty when the editor reports none. */
      readonly edits: ReadonlyArray<LineEdit>;
    }
  | { readonly _tag: "SelectedLines"; readonly start: number; readonly end: number }
  /** apps/web's FileSelectionToolbar: text selected across these lines, and where its toolbar goes. */
  | {
      readonly _tag: "SelectedText";
      readonly start: number;
      readonly end: number;
      readonly placement: SelectionPlacement;
    }
  | { readonly _tag: "ClearedText" };

/** The toolbar a text selection shows; a press on it keeps the selection it acts on. */
export const FILE_SELECTION_TOOLBAR_ATTRIBUTE = "data-file-selection-toolbar";

type EditorPosition = { readonly line: number; readonly character: number };

/**
 * apps/web's resolveEditorSelectedLineRange: the 1-based lines the non-collapsed selections
 * cover. One that ends at column 0 of a later line covers through the previous line's break.
 */
export function editorSelectedLineRange(
  selections:
    | ReadonlyArray<{ readonly start: EditorPosition; readonly end: EditorPosition }>
    | undefined,
  lineCount: number,
): { readonly start: number; readonly end: number } | null {
  if (!selections || selections.length === 0 || lineCount <= 0) return null;
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const selection of selections) {
    const reversed =
      selection.start.line > selection.end.line ||
      (selection.start.line === selection.end.line &&
        selection.start.character > selection.end.character);
    const from = reversed ? selection.end : selection.start;
    const to = reversed ? selection.start : selection.end;
    if (from.line === to.line && from.character === to.character) continue;
    const startLine = Math.max(1, Math.min(lineCount, from.line + 1));
    const rawEnd = to.line > from.line && to.character === 0 ? to.line : to.line + 1;
    const endLine = Math.max(startLine, Math.min(lineCount, rawEnd));
    min = Math.min(min, startLine);
    max = Math.max(max, endLine);
  }
  return max >= min ? { start: min, end: max } : null;
}

/** apps/web's resolveVisibleSelectionPlacement: the visible part of the selection's boxes. */
const visiblePlacement = (bounds: DOMRect, rects: ReadonlyArray<DOMRect>) => {
  const visible = rects.filter(
    (rect) => (rect.width > 0 || rect.height > 0) && isSelectionRectVisible(rect, [bounds]),
  );
  if (visible.length === 0) return null;
  return {
    bounds: { left: bounds.left, top: bounds.top, right: bounds.right, bottom: bounds.bottom },
    selectionTop: Math.min(...visible.map((rect) => rect.top)),
    selectionBottom: Math.max(...visible.map((rect) => rect.bottom)),
    anchorLeft: Math.max(bounds.left, Math.min(...visible.map((rect) => rect.left))),
  };
};

type CommentGroup = { readonly ids: ReadonlyArray<string> };
type FileEditor = Editor<"file", CommentGroup, undefined>;

/**
 * apps/web's EditableFileSurface, in a `DiffsContainer` whose children are the comments under
 * the lines (Pierre leaves its light DOM to the view). A line selection emits lines to comment
 * on; each edit reports where the comments moved. Pass a new `contents` only for a disk change.
 */
const markersOf = (
  markers: ReadonlyArray<{ readonly line: number; readonly message: string }> | undefined,
): Array<Marker> =>
  (markers ?? []).map((marker) => ({
    start: { line: marker.line - 1, character: 0 },
    end: { line: marker.line - 1, character: Number.MAX_SAFE_INTEGER },
    severity: "error" as const,
    message: marker.message,
    source: "workflows",
  }));

export const RenderEditableFile = Mount.makeStream(
  "RenderEditableFile",
  {
    args: {
      fileName: Schema.String,
      contents: Schema.String,
      theme: Schema.Literals(["dark", "light"]),
      wrap: Schema.Boolean,
      revealLine: Schema.Number,
      commentable: Schema.Boolean,
      slots: Schema.Array(FileCommentSlot),
      /** The lines an open draft comments on; the gutter, selection and dismissal rest meanwhile. */
      drafting: Schema.NullOr(Schema.Struct({ start: Schema.Number, end: Schema.Number })),
      editable: Schema.Boolean,
      /** Names the file per environment and thread, so the view goes back to where it was read. */
      positionKey: Schema.optionalKey(Schema.String),
      /** Problems to underline, by 1-based line, as apps/web's workflow editor draws them. */
      markers: Schema.optionalKey(
        Schema.Array(Schema.Struct({ line: Schema.Number, message: Schema.String })),
      ),
      /** Bumped to clear the text selection after its toolbar quoted it. */
      clearTextSelection: Schema.optionalKey(Schema.Number),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<EditableFileOutput>((queue) =>
      Effect.gen(function* () {
        if (typeof window === "undefined" || !("attachShadow" in node)) return;
        const diffs = yield* loadDiffs;
        const edit = yield* Effect.promise(() => import("@pierre/diffs/edit"));

        let current = initial;
        let instance: File<CommentGroup> | null = null;
        let renderedTheme = "";
        let editor: FileEditor | null = null;
        let markersReady = false;
        let detachEditor: (() => void) | null = null;
        // The editor's text, which `contents` only replaces when it changes on disk.
        let text = initial.contents;
        let input: FileContents = { name: initial.fileName, contents: text };
        let replacing = false;
        let lastScrollKey = "";
        let drawnDrafting = "null";
        const annotationsOf = (slots: ReadonlyArray<FileCommentSlot>) =>
          slots.map((slot): LineAnnotation<CommentGroup> => ({
            lineNumber: slot.lineNumber,
            metadata: { ids: slot.ids },
          }));
        // New objects for each `slots`: mid-edit, Pierre names a slot after the line an
        // annotation object was first seen on, so a moved comment's slot follows the caller's.
        let annotations = annotationsOf(initial.slots);

        const fileRoot = (): ParentNode => node.shadowRoot ?? node;
        const column = node.closest<HTMLElement>(`[${FILE_CONTENT_ATTRIBUTE}]`);
        const focusTarget = () =>
          column?.querySelector<HTMLElement>(`[${FILE_CONTENT_FOCUS_ATTRIBUTE}]`) ?? null;

        const mark = (args: typeof initial) => {
          const root = fileRoot();
          for (const element of root.querySelectorAll(`[${REVEAL_ATTRIBUTE}]`)) {
            element.removeAttribute(REVEAL_ATTRIBUTE);
          }
          const revealed =
            args.revealLine > 0
              ? root.querySelector(`[data-content] [data-line="${args.revealLine}"]`)
              : null;
          if (revealed) {
            revealed.setAttribute(REVEAL_ATTRIBUTE, "");
            root
              .querySelector(`[data-column-number="${args.revealLine}"]`)
              ?.setAttribute(REVEAL_ATTRIBUTE, "");
          }
          const target = revealed;
          const scrollKey = `${args.revealLine}`;
          if (scrollKey !== lastScrollKey && target) {
            lastScrollKey = scrollKey;
            target.scrollIntoView({ block: "center" });
          }
        };

        const focusEditor = () => {
          const target = focusTarget();
          if (editor === null || target === null || document.activeElement !== target) return;
          // Without a caret the editor focuses with no selection, so no caret shows.
          const hasCaret = (editor.getViewState().selections?.length ?? 0) > 0;
          editor.focus(
            hasCaret
              ? { preventScroll: true }
              : {
                  preventScroll: true,
                  lineNumber: current.revealLine > 0 ? current.revealLine : "first-visible",
                },
          );
        };

        const attach = () => {
          const file = instance;
          if (file === null || editor !== null) return;
          const start = () => {
            if (instance !== file || editor !== null || !current.editable) return;
            const next: FileEditor = new edit.Editor<"file", CommentGroup, undefined>("file", {
              // The text document exists only once the editor attaches, as apps/web's onAttach.
              onAttach: (attached) => {
                markersReady = true;
                attached.setMarkers(markersOf(current.markers));
              },
            });
            editor = next;
            detachEditor = next.edit(file);
            focusEditor();
          };
          if (file.isReadyToEdit()) start();
          else void file.__prepareForEditing()?.then(start, () => undefined);
        };

        const detach = () => {
          markersReady = false;
          detachEditor?.();
          detachEditor = null;
          editor = null;
        };

        // apps/web's beginComment: the editor lets go of its selection and focus for the draft.
        const selectLines = (range: { readonly start: number; readonly end: number } | null) => {
          if (range === null) return;
          const { start, end } = toLineRange(range);
          editor?.setSelections([]);
          editor?.blur();
          Queue.offerUnsafe(queue, { _tag: "SelectedLines", start, end });
        };

        // apps/web's FileSelectionToolbar: a text selection in a commentable file offers Quote and
        // Comment beside it.
        const scroller = node.parentElement ?? node;
        let reported = "";
        const report = (output: EditableFileOutput) => {
          const key = JSON.stringify(output);
          if (key === reported) return;
          reported = key;
          Queue.offerUnsafe(queue, output);
        };
        const clearText = () => report({ _tag: "ClearedText" });
        const reportText = () => {
          const root = node.shadowRoot;
          const range =
            editor === null || !current.commentable || current.drafting !== null || root === null
              ? null
              : editorSelectedLineRange(
                  editor.getViewState().selections,
                  countLineBreaks(text) + 1,
                );
          if (range === null || root === null) return clearText();
          const bounds = scroller.getBoundingClientRect();
          const lineRects = [...root.querySelectorAll<HTMLElement>("[data-line]")]
            .filter((row) => {
              const line = Number(row.dataset["line"]);
              return line >= range.start && line <= range.end;
            })
            .map((row) => row.getBoundingClientRect());
          const placement =
            visiblePlacement(
              bounds,
              [...root.querySelectorAll<HTMLElement>("[data-selection-range]")].map((element) =>
                element.getBoundingClientRect(),
              ),
            ) ?? visiblePlacement(bounds, lineRects);
          if (placement === null) return clearText();
          report({ _tag: "SelectedText", ...range, placement });
        };

        const optionsOf = (args: typeof initial): FileOptions<CommentGroup, undefined> => {
          const { name, themes } = diffThemesFor(diffs, args.theme);
          renderedTheme = name;
          const open = args.commentable && args.drafting === null;
          return {
            theme: themes,
            themeType: args.theme,
            disableFileHeader: true,
            overflow: args.wrap ? "wrap" : "scroll",
            tokenizeMaxLength: 400_000,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            unsafeCSS: `${DIFF_SURFACE_CSS}\n${REVEAL_CSS}`,
            enableGutterUtility: open,
            enableLineSelection: open,
            // A gutter press or drag ends as a line selection, which opens the draft.
            onGutterUtilityClick: () => undefined,
            onLineSelectionEnd: selectLines,
            onEditChange: (event) => {
              // The editor uses one line ending throughout. Undoing back to the loaded text must
              // restore the original line endings, including mixed ones.
              const atBaseline = event.file.contents === diffs.uniformLineEndings(current.contents);
              if (text === current.contents && atBaseline) {
                // A reload is an undoable edit that would autosave the previous file over it.
                event.editor.getEditState()?.document?.clearHistory();
                return;
              }
              const contents = atBaseline ? current.contents : event.file.contents;
              if (replacing || contents === text) return;
              text = contents;
              const lines = (event.lineAnnotations ?? []).flatMap((annotation) =>
                annotation.metadata.ids.map((id) => ({ id, lineNumber: annotation.lineNumber })),
              );
              const document = event.editor.getEditState()?.document;
              const edits =
                document === undefined
                  ? []
                  : lineEdits(event.changes, document).map(
                      ({ range, text, start, end, lineDelta, reachesLineEnd }) => ({
                        range,
                        text,
                        start,
                        end,
                        lineDelta,
                        reachesLineEnd,
                      }),
                    );
              Queue.offerUnsafe(queue, { _tag: "Edited", contents, lines, edits });
            },
            onPostRender: (fileNode: HTMLElement) => {
              markLongLineNotes(fileNode);
              mark(current);
            },
          };
        };

        const renderInstance = (forceRender: boolean) => {
          instance?.render({
            file: input,
            fileContainer: node,
            lineAnnotations: annotations,
            forceRender,
          });
        };

        // The draft's lines stay selected while it is open, as apps/web's.
        const selectDrafting = (file: File<CommentGroup>, args: typeof initial) => {
          const drafting = JSON.stringify(args.drafting);
          if (drafting === drawnDrafting) return;
          drawnDrafting = drafting;
          file.setSelectedLines(args.drafting === null ? null : { ...args.drafting });
        };

        const draw = (args: typeof initial) => {
          const previous = current;
          current = args;
          if (previous.revealLine !== args.revealLine) scroll.revealed(args.revealLine);
          // apps/web's beginComment: a draft takes the selection's place.
          if (previous.drafting === null && args.drafting !== null) {
            editor?.setSelections([]);
            editor?.blur();
            clearText();
          }
          if ((previous.clearTextSelection ?? 0) !== (args.clearTextSelection ?? 0)) {
            editor?.setSelections([]);
            node.ownerDocument.getSelection()?.removeAllRanges();
            clearText();
          }
          if (markersReady && JSON.stringify(previous.markers) !== JSON.stringify(args.markers)) {
            editor?.setMarkers(markersOf(args.markers));
          }
          const file = instance;
          if (file === null) return;
          const contentsChanged = previous.contents !== args.contents && args.contents !== text;
          if (contentsChanged) {
            text = args.contents;
            input = { name: args.fileName, contents: args.contents };
          }
          if (JSON.stringify(previous.slots) !== JSON.stringify(args.slots)) {
            annotations = annotationsOf(args.slots);
          }
          const optionsChanged =
            previous.wrap !== args.wrap ||
            previous.theme !== args.theme ||
            renderedTheme !== diffThemesFor(diffs, args.theme).name ||
            previous.commentable !== args.commentable ||
            (previous.drafting === null) !== (args.drafting === null);
          if (optionsChanged) file.setOptions(optionsOf(args));
          replacing = contentsChanged;
          try {
            renderInstance(optionsChanged);
          } finally {
            replacing = false;
          }
          selectDrafting(file, args);
          if (args.editable) attach();
          else detach();
          mark(args);
        };

        // apps/web's installFileEditorDismissal.
        const dismiss = () => {
          editor?.setSelections([]);
          instance?.setSelectedLines(null);
          const active = node.shadowRoot?.activeElement;
          if (active instanceof HTMLElement) active.blur();
        };
        const toolbar = () =>
          node.ownerDocument.querySelector<HTMLElement>(`[${FILE_SELECTION_TOOLBAR_ATTRIBUTE}]`);
        const onPointerDown = (event: PointerEvent) => {
          const path = event.composedPath();
          if (current.drafting !== null || path.includes(node)) return;
          const actions = toolbar();
          if (actions !== null && path.includes(actions)) return;
          dismiss();
        };
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape" || current.drafting !== null) return;
          const active = node.shadowRoot?.activeElement;
          if (active?.hasAttribute("data-content") !== true) return;
          event.stopImmediatePropagation();
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          dismiss();
          // The blur leaves focus on the page, where the file dialog hears no keys.
          node.closest<HTMLElement>('[data-slot="dialog-popup"]')?.focus({ preventScroll: true });
        };
        // Panel focus lands on the column's target and passes to the editor; the hand-off waits
        // a microtask, as apps/web's, because workspace focus checks that focus stayed there.
        const onFocusIn = (event: FocusEvent) => {
          if (event.target instanceof HTMLElement && event.target === focusTarget()) {
            queueMicrotask(focusEditor);
          }
        };
        // A press inside a comment is not a line selection or a caret: Pierre listens inside the
        // shadow root, which a capture listener on its host runs before.
        const keepCommentPresses = (event: Event) => {
          const target = event.composedPath()[0];
          if (target instanceof Element && target.closest(`[${COMMENT_ANNOTATION_ATTRIBUTE}]`)) {
            event.stopPropagation();
          }
        };

        // Pierre's File draws every row, so the saved line is always there to go back to.
        const scroll = yield* keepFileScroll(scroller, initial.positionKey, initial.revealLine, {
          root: fileRoot,
        });
        if (scroll.restored) lastScrollKey = `${initial.revealLine}`;
        const selectionActions = observeSelectionActions({
          element: scroller,
          getActionElement: toolbar,
          restoreAfterScroll: true,
          immediateMultiClick: true,
          onSelection: reportText,
          onDismiss: clearText,
        });
        // Pierre's editor moves its selection on Shift+Arrow, Select All and Escape without a
        // selectionchange.
        const onSelectionKey = (event: KeyboardEvent) => {
          if (event.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            selectionActions.cancel();
            clearText();
            return;
          }
          selectionActions.selectionChanged();
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            node.addEventListener("keydown", onSelectionKey);
            node.addEventListener("keyup", onSelectionKey);
            document.addEventListener("selectionchange", selectionActions.selectionChanged);
          }),
          () =>
            Effect.sync(() => {
              node.removeEventListener("keydown", onSelectionKey);
              node.removeEventListener("keyup", onSelectionKey);
              document.removeEventListener("selectionchange", selectionActions.selectionChanged);
              selectionActions.dispose();
            }),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            document.addEventListener("pointerdown", onPointerDown, true);
            document.addEventListener("keydown", onKeyDown, true);
            column?.addEventListener("focusin", onFocusIn);
            node.addEventListener("pointerdown", keepCommentPresses, true);
            // The panel may have focused the target before this mount started listening.
            if (document.activeElement === focusTarget()) queueMicrotask(focusEditor);
          }),
          () =>
            Effect.sync(() => {
              document.removeEventListener("pointerdown", onPointerDown, true);
              document.removeEventListener("keydown", onKeyDown, true);
              column?.removeEventListener("focusin", onFocusIn);
              node.removeEventListener("pointerdown", keepCommentPresses, true);
              detach();
              instance?.cleanUp();
              instance = null;
            }),
        );
        // Pierre asks its owner to draw again, as on a highlight or a theme load.
        instance = new diffs.File<CommentGroup>(optionsOf(initial), undefined, () =>
          renderInstance(false),
        );
        renderInstance(false);
        selectDrafting(instance, initial);
        if (initial.editable) attach();
        yield* Stream.runForEach(changes, (args) => Effect.sync(() => draw(args))).pipe(
          Effect.forkScoped,
        );
        yield* onThemeSyntaxChange(() => {
          if (instance === null || diffThemesFor(diffs, current.theme).name === renderedTheme) {
            return;
          }
          instance.setOptions(optionsOf(current));
          renderInstance(true);
        });
      }),
    ),
);

export type ReadOnlyFileOutput = Extract<
  EditableFileOutput,
  { readonly _tag: "SelectedText" } | { readonly _tag: "ClearedText" }
>;

/**
 * apps/web's ReadOnlySourcePreview with its Quote toolbar: a file no one may edit, in Pierre's
 * CodeView with its own find, reporting the lines a text selection covers. `node` is the scroll
 * container.
 */
export const RenderReadOnlyFile = Mount.makeStream(
  "RenderReadOnlyFile",
  {
    args: {
      ...PierreFileArgs.fields,
      /** Bumped to clear the text selection after its toolbar quoted it. */
      clearTextSelection: Schema.optionalKey(Schema.Number),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<ReadOnlyFileOutput>((queue) =>
      Effect.gen(function* () {
        if (typeof window === "undefined" || !("attachShadow" in node)) return;
        const selection = new SourceSelection();
        let contents = initial.contents;
        let reported = "";
        const report = (output: ReadOnlyFileOutput) => {
          const key = JSON.stringify(output);
          if (key === reported) return;
          reported = key;
          Queue.offerUnsafe(queue, output);
        };
        const clearText = () => report({ _tag: "ClearedText" });
        // apps/web's resolveQuoteSelection: the selection's own boxes, else its mounted lines.
        const reportText = () => {
          const root = node.querySelector("diffs-container")?.shadowRoot ?? null;
          const lines =
            root === null ? null : selection.selectedLineRange(root, fileRows(contents));
          if (root === null || lines === null) return clearText();
          const range = { start: lines.startLine, end: lines.endLine };
          const bounds = node.getBoundingClientRect();
          let rects: Array<DOMRect> = [];
          try {
            const composed = node.ownerDocument
              .getSelection()
              ?.getComposedRanges({ shadowRoots: [root] })[0];
            if (
              composed &&
              root.contains(composed.startContainer) &&
              root.contains(composed.endContainer)
            ) {
              const domRange = node.ownerDocument.createRange();
              domRange.setStart(composed.startContainer, composed.startOffset);
              domRange.setEnd(composed.endContainer, composed.endOffset);
              rects = [...domRange.getClientRects()];
            }
          } catch {
            rects = [];
          }
          const lineRects = [...root.querySelectorAll<HTMLElement>("[data-line]")]
            .filter((row) => {
              const line = Number(row.dataset["line"]);
              return line >= range.start && line <= range.end;
            })
            .map((row) => row.getBoundingClientRect());
          const placement = visiblePlacement(bounds, rects) ?? visiblePlacement(bounds, lineRects);
          if (placement === null) return clearText();
          report({ _tag: "SelectedText", ...range, placement });
        };
        const selectionActions = observeSelectionActions({
          element: node,
          getActionElement: () =>
            node.ownerDocument.querySelector<HTMLElement>(`[${FILE_SELECTION_TOOLBAR_ATTRIBUTE}]`),
          restoreAfterScroll: true,
          immediateMultiClick: true,
          onSelection: reportText,
          onDismiss: clearText,
        });
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            document.addEventListener("selectionchange", selectionActions.selectionChanged),
          ),
          () =>
            Effect.sync(() => {
              document.removeEventListener("selectionchange", selectionActions.selectionChanged);
              selectionActions.dispose();
            }),
        );
        yield* drawPierreFile(node, initial, changes, selection, (previous, next) => {
          contents = next.contents;
          if ((previous.clearTextSelection ?? 0) !== (next.clearTextSelection ?? 0)) {
            selection.clear();
            node.ownerDocument.getSelection()?.removeAllRanges();
            clearText();
          }
        }).pipe(Effect.forkScoped);
      }),
    ),
);
