import type { File } from "@pierre/diffs";
import type { Editor } from "@pierre/diffs/edit";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Mount } from "effect/ui";

import {
  collectLineMatches,
  DIFF_SURFACE_CSS,
  diffThemesFor,
  FIND_CSS,
  loadDiffs,
  onThemeSyntaxChange,
  PREFERRED_HIGHLIGHTER,
  toLineRange,
} from "../../lib/pierreDiff.ts";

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

export type EditableFileOutput =
  | { readonly _tag: "Edited"; readonly contents: string }
  | { readonly _tag: "PressedGutter"; readonly start: number; readonly end: number };

type FileEditor = Editor<"file", undefined, undefined>;

/**
 * apps/web's EditableFileSurface: Pierre's file view with its editor attached while `editable`.
 * A new `contents` replaces the editor's document, so pass one only for a change on disk.
 */
export const RenderEditableFile = Mount.makeStream(
  "RenderEditableFile",
  {
    args: {
      fileName: Schema.String,
      contents: Schema.String,
      theme: Schema.Literals(["dark", "light"]),
      wrap: Schema.Boolean,
      query: Schema.String,
      activeMatch: Schema.Number,
      revealLine: Schema.Number,
      commentable: Schema.Boolean,
      /** A review comment form is open: the gutter and dismissal step aside, as apps/web's. */
      commentOpen: Schema.Boolean,
      editable: Schema.Boolean,
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.callback<EditableFileOutput>((queue) =>
      Effect.gen(function* () {
        if (typeof window === "undefined" || !("innerHTML" in node)) return;
        const diffs = yield* loadDiffs;
        const edit = yield* Effect.promise(() => import("@pierre/diffs/edit"));
        const highlights =
          typeof CSS !== "undefined" && "highlights" in CSS ? CSS.highlights : null;

        let current = initial;
        let instance: File<undefined> | null = null;
        let renderedTheme = "";
        let editor: FileEditor | null = null;
        let detachEditor: (() => void) | null = null;
        // The editor's text, which `contents` only replaces when it changes on disk.
        let text = initial.contents;
        let replacing = false;
        let lastScrollKey = "";

        const fileRoot = (): ParentNode =>
          node.querySelector(diffs.DIFFS_TAG_NAME)?.shadowRoot ?? node;
        const column = node.closest<HTMLElement>(`[${FILE_CONTENT_ATTRIBUTE}]`);
        const focusTarget = () =>
          column?.querySelector<HTMLElement>(`[${FILE_CONTENT_FOCUS_ATTRIBUTE}]`) ?? null;

        const mark = (args: typeof initial) => {
          const root = fileRoot();
          if (highlights) {
            highlights.delete("t3-find");
            highlights.delete("t3-find-active");
          }
          const matches = collectLineMatches(root, args.query);
          const active = matches[args.activeMatch];
          if (highlights && matches.length > 0) {
            highlights.set("t3-find", new Highlight(...matches.map((match) => match.range)));
            if (active) highlights.set("t3-find-active", new Highlight(active.range));
          }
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
          const target = active?.line ?? revealed;
          const scrollKey = `${args.query}:${args.activeMatch}:${args.revealLine}`;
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
            const next: FileEditor = new edit.Editor("file", { searchPanel: "host" });
            editor = next;
            detachEditor = next.edit(file);
            focusEditor();
          };
          if (file.isReadyToEdit()) start();
          else void file.__prepareForEditing()?.then(start, () => undefined);
        };

        const detach = () => {
          detachEditor?.();
          detachEditor = null;
          editor = null;
        };

        const create = (args: typeof initial) => {
          detach();
          instance?.cleanUp();
          node.innerHTML = "";
          const { name, themes } = diffThemesFor(diffs, args.theme);
          renderedTheme = name;
          const file = new diffs.File<undefined>({
            theme: themes,
            themeType: args.theme,
            disableFileHeader: true,
            overflow: args.wrap ? "wrap" : "scroll",
            tokenizeMaxLength: 400_000,
            preferredHighlighter: PREFERRED_HIGHLIGHTER,
            unsafeCSS: `${DIFF_SURFACE_CSS}\n${FIND_CSS}\n${REVEAL_CSS}`,
            enableGutterUtility: args.commentable && !args.commentOpen,
            onGutterUtilityClick: (range) => {
              const { start, end } = toLineRange(range);
              Queue.offerUnsafe(queue, { _tag: "PressedGutter", start, end });
            },
            onEditChange: (event) => {
              const contents = event.file.contents;
              if (replacing || contents === text) return;
              text = contents;
              Queue.offerUnsafe(queue, { _tag: "Edited", contents });
            },
            onPostRender: () => mark(current),
          });
          instance = file;
          file.render({ file: { name: args.fileName, contents: text }, containerWrapper: node });
          if (args.editable) attach();
        };

        const draw = (args: typeof initial) => {
          const previous = current;
          current = args;
          const file = instance;
          if (
            file === null ||
            previous.fileName !== args.fileName ||
            previous.theme !== args.theme ||
            renderedTheme !== diffThemesFor(diffs, args.theme).name
          ) {
            if (previous.contents !== args.contents) text = args.contents;
            create(args);
            return;
          }
          if (
            previous.wrap !== args.wrap ||
            previous.commentable !== args.commentable ||
            previous.commentOpen !== args.commentOpen
          ) {
            file.setOptions({
              ...file.options,
              overflow: args.wrap ? "wrap" : "scroll",
              enableGutterUtility: args.commentable && !args.commentOpen,
            });
            file.rerender();
          }
          if (previous.contents !== args.contents && args.contents !== text) {
            text = args.contents;
            replacing = true;
            try {
              file.render({ file: { name: args.fileName, contents: args.contents } });
            } finally {
              replacing = false;
            }
          }
          if (args.editable) attach();
          else detach();
          mark(args);
        };

        // apps/web's installFileEditorDismissal.
        const dismiss = () => {
          editor?.setSelections([]);
          instance?.setSelectedLines(null);
          const active = node.querySelector(diffs.DIFFS_TAG_NAME)?.shadowRoot?.activeElement;
          if (active instanceof HTMLElement) active.blur();
        };
        const onPointerDown = (event: PointerEvent) => {
          if (current.commentOpen || event.composedPath().includes(node)) return;
          dismiss();
        };
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape" || current.commentOpen) return;
          const active = node.querySelector(diffs.DIFFS_TAG_NAME)?.shadowRoot?.activeElement;
          if (active?.hasAttribute("data-content") !== true) return;
          event.stopImmediatePropagation();
          if (event.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          dismiss();
        };
        // Panel focus lands on the column's target and passes to the editor; the hand-off waits
        // a microtask, as apps/web's, because workspace focus checks that focus stayed there.
        const onFocusIn = (event: FocusEvent) => {
          if (event.target instanceof HTMLElement && event.target === focusTarget()) {
            queueMicrotask(focusEditor);
          }
        };

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            document.addEventListener("pointerdown", onPointerDown, true);
            document.addEventListener("keydown", onKeyDown, true);
            column?.addEventListener("focusin", onFocusIn);
          }),
          () =>
            Effect.sync(() => {
              document.removeEventListener("pointerdown", onPointerDown, true);
              document.removeEventListener("keydown", onKeyDown, true);
              column?.removeEventListener("focusin", onFocusIn);
              highlights?.delete("t3-find");
              highlights?.delete("t3-find-active");
              detach();
              instance?.cleanUp();
              instance = null;
            }),
        );
        create(initial);
        yield* Stream.runForEach(changes, (args) => Effect.sync(() => draw(args))).pipe(
          Effect.forkScoped,
        );
        yield* onThemeSyntaxChange(() => {
          if (instance !== null) create(current);
        });
      }),
    ),
);
