import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  findRenderedFragmentIn,
  fragmentHrefOf,
  isPlainClick,
} from "../../lib/markdown/fragments.ts";
import { ChatMarkdown, markdownFindText } from "../../lib/wordsMarkdown.ts";
import { MarkdownHostPaths } from "../../lib/markdown/serverOrigin.ts";
import { Spinner, VirtualList } from "../../ui/index.ts";
import { FILE_CONTENT_FOCUS_ATTRIBUTE } from "./editableFile.ts";
import { countLineBreaks } from "./lineBreaks.ts";
import { findMarkdownFragment, type MarkdownPiece, markdownPieces } from "./markdownPieces.ts";
import { selectAllWithin } from "./openXml/workerClient.ts";
import { type FindRows, RenderedMarkdownFind } from "./RenderedMarkdownFind.ts";

// apps/web's ChunkedMarkdown: a large Markdown file split into pieces of about a screen each,
// drawn only while they are in or near view. Find counts the others from their text.

const ESTIMATED_LINE_PX = 24;
const ROW_SELECTOR = "[data-markdown-find-row]";

/** A piece to draw and the fragment id to scroll to inside it. */
interface Destination {
  readonly index: number;
  readonly id: string;
}

/** The file's pieces, and the text find reads from each. */
interface Pieces {
  readonly pieces: readonly MarkdownPiece[];
  /** The text the pieces were cut from. */
  readonly text: string;
  readonly find: FindRows;
}

const PiecesSchema = Schema.declare(
  (input: unknown): input is Pieces =>
    typeof input === "object" && input !== null && "pieces" in input && "find" in input,
);

// Parsing a file takes about 100 ms per MB, so the last few files' pieces are kept.
const recentPieces: Array<{ readonly text: string; readonly pieces: readonly MarkdownPiece[] }> =
  [];
const MAX_RECENT_PIECES = 2;

function piecesOf(text: string): readonly MarkdownPiece[] {
  const recent = recentPieces.find((entry) => entry.text === text);
  if (recent) return recent.pieces;
  const pieces = markdownPieces(text);
  recentPieces.unshift({ text, pieces });
  recentPieces.length = Math.min(recentPieces.length, MAX_RECENT_PIECES);
  return pieces;
}

// A piece's shown text for find, collected once per place its links resolve from.
const findTextByPiece = new WeakMap<MarkdownPiece, Map<string, string>>();
const piecesIds = new WeakMap<readonly MarkdownPiece[], number>();
let nextPiecesId = 0;

function findRowsOf(
  pieces: readonly MarkdownPiece[],
  cwd: string,
  windowsDrivePaths: boolean | undefined,
): FindRows {
  const base = `${cwd}\0${windowsDrivePaths}`;
  let id = piecesIds.get(pieces);
  if (id === undefined) piecesIds.set(pieces, (id = nextPiecesId++));
  return {
    count: pieces.length,
    key: `${id}\0${base}`,
    text: (row) => {
      const piece = pieces[row];
      if (piece === undefined) return "";
      if (piece.plainText !== undefined) return piece.plainText;
      let byBase = findTextByPiece.get(piece);
      if (byBase === undefined) findTextByPiece.set(piece, (byBase = new Map()));
      let shown = byBase.get(base);
      if (shown === undefined) {
        shown = markdownFindText(piece.html, piece.source, cwd, windowsDrivePaths);
        byBase.set(base, shown);
      }
      return shown;
    },
  };
}

// While a file downloads, a parse reads all of it so far, so the pieces follow the text only once
// it has doubled.
const parsedWhileLoading = new Map<string, string>();
const MAX_LOADING_FILES = 4;

function parsedText(positionKey: string, text: string, loading: boolean): string {
  if (!loading) {
    parsedWhileLoading.delete(positionKey);
    return text;
  }
  const parsed = parsedWhileLoading.get(positionKey);
  if (parsed !== undefined && text.length < 2 * parsed.length) return parsed;
  parsedWhileLoading.delete(positionKey);
  parsedWhileLoading.set(positionKey, text);
  const oldest = parsedWhileLoading.keys().next();
  if (parsedWhileLoading.size > MAX_LOADING_FILES && !oldest.done) {
    parsedWhileLoading.delete(oldest.value);
  }
  return text;
}

const Position = Schema.Struct({ index: Schema.Number, viewOffset: Schema.Number });
type Position = typeof Position.Type;

// apps/web's previewPosition: reading positions outlive the preview, which unmounts when the
// file or thread changes.
const savedPositions = new Map<string, Position>();
const MAX_SAVED_POSITIONS = 100;

function savePosition(key: string, position: Position) {
  savedPositions.delete(key);
  savedPositions.set(key, position);
  const oldest = savedPositions.keys().next();
  if (savedPositions.size > MAX_SAVED_POSITIONS && !oldest.done) {
    savedPositions.delete(oldest.value);
  }
}

const rowIndexOf = (row: Element) => Number(row.getAttribute("data-markdown-find-row"));

/**
 * apps/web's copyEnclosedMarkdown: the list draws only some pieces, so a selection that holds all
 * of it copies the file's source in its place, keeping any selected text around it.
 */
function copyEnclosedMarkdown(event: ClipboardEvent, list: Element, markdown: string) {
  const { ownerDocument } = list;
  const selection = ownerDocument.getSelection();
  if (!event.clipboardData || selection?.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const listRange = ownerDocument.createRange();
  listRange.selectNode(list);
  type Point = readonly [Node, number];
  const listStart: Point = [listRange.startContainer, listRange.startOffset];
  const listEnd: Point = [listRange.endContainer, listRange.endOffset];
  const selectionStart: Point = [range.startContainer, range.startOffset];
  const selectionEnd: Point = [range.endContainer, range.endOffset];
  // A span whose end comes before its start collapses to no text.
  const span = (from: Point, to: Point) => {
    const part = ownerDocument.createRange();
    part.setStart(...from);
    part.setEnd(...to);
    return part;
  };
  const startsOutside = range.compareBoundaryPoints(Range.START_TO_START, listRange) <= 0;
  const endsOutside = range.compareBoundaryPoints(Range.END_TO_END, listRange) >= 0;
  // A page-wide Select All in Chromium can end in the last row's text instead of past the list,
  // so a side inside the list counts only if it leaves none of the list's text out. A selection
  // wholly inside the list is left to the drawn pieces.
  if (
    !(startsOutside || endsOutside) ||
    !range.intersectsNode(list) ||
    (!startsOutside && span(listStart, selectionStart).toString().trim()) ||
    (!endsOutside && span(selectionEnd, listEnd).toString().trim())
  ) {
    return;
  }
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  // Selection text keeps the page's line breaks between blocks; Range.toString drops them.
  const textOf = (part: Range) => {
    selection.removeAllRanges();
    selection.addRange(part);
    return selection.toString();
  };
  const text = [
    textOf(span(selectionStart, listStart)),
    markdown,
    textOf(span(listEnd, selectionEnd)),
  ]
    .filter((part) => part.trim())
    .join("\n");
  if (anchorNode && focusNode) {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  event.preventDefault();
  // A drawn piece's own handler may already have written just its part.
  event.clipboardData.clearData();
  event.clipboardData.setData("text/plain", text);
}

/**
 * The scroller's own behaviour, as apps/web's ChunkedMarkdown: Cmd/Ctrl+A selects the file, and
 * copying all of it copies the whole file though only some pieces are drawn; a footnote or
 * heading link jumps to its target in another piece; the reading position is kept for the next
 * visit. Emits the piece a link needs drawn.
 */
const MountChunkedScroller = Mount.makeStream(
  "ChunkedMarkdownScroller",
  {
    args: {
      pieces: PiecesSchema,
      /** The whole file, which copying all of it copies. */
      text: Schema.String,
      positionKey: Schema.String,
      restore: Schema.NullOr(Position),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        let args = initial;
        let restore = initial.restore;
        let fragment: Destination | null = null;
        let frame = 0;

        const settle = () => {
          frame = 0;
          const top = node.getBoundingClientRect().top;
          const rows = [...node.querySelectorAll(ROW_SELECTOR)];
          if (restore !== null) {
            const index = restore.index;
            const row = rows.find((element) => rowIndexOf(element) === index);
            if (!row) return;
            // The list scrolls the piece to the top first, or as far as the end lets it; the
            // offset into the piece is restored after.
            const shift = row.getBoundingClientRect().top - top;
            const atEnd = node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
            if (Math.abs(shift) > 1 && !atEnd) return;
            node.scrollTop += shift - restore.viewOffset;
            restore = null;
          }
          const target = fragment === null ? null : drawnTarget(fragment);
          if (target) {
            fragment = null;
            target.scrollIntoView({ block: "start" });
          }
          const first = rows.find((row) => row.getBoundingClientRect().bottom > top);
          if (first) {
            savePosition(args.positionKey, {
              index: rowIndexOf(first),
              viewOffset: first.getBoundingClientRect().top - top,
            });
          }
        };
        const drawnTarget = ({ index, id }: Destination) => {
          const row = node.querySelector(`[data-markdown-find-row="${index}"]`);
          return row === null ? null : findRenderedFragmentIn(row, id);
        };
        const schedule = () => {
          if (frame === 0) frame = requestAnimationFrame(settle);
        };

        // The reader scrolling first keeps the place they scrolled to, over a saved place or a
        // link's target still waiting for its piece.
        const dropHolds = () => {
          restore = null;
          fragment = null;
        };
        const onKeyDown = (event: KeyboardEvent) => {
          dropHolds();
          selectAllWithin(node, event);
        };
        const onCopy = (event: ClipboardEvent) => {
          const list = node.querySelector('[data-slot="virtual-list"]');
          if (list !== null) {
            copyEnclosedMarkdown(event, list, args.text);
          }
        };
        const onClick = (event: MouseEvent) => {
          const href = fragmentHrefOf(event);
          if (href === null || !isPlainClick(event)) return;
          // Unknown here, the piece's own Markdown may still find it.
          const destination = findMarkdownFragment(args.pieces.pieces, href);
          if (destination === null) return;
          event.preventDefault();
          event.stopPropagation();
          const drawn = drawnTarget(destination);
          if (drawn) {
            drawn.scrollIntoView({ block: "start" });
            return;
          }
          fragment = destination;
          Queue.offerUnsafe(queue, destination.index);
        };

        const observer = new MutationObserver(schedule);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            node.addEventListener("keydown", onKeyDown);
            node.addEventListener("copy", onCopy);
            node.addEventListener("click", onClick, { capture: true });
            node.addEventListener("scroll", schedule, { passive: true });
            node.addEventListener("wheel", dropHolds, { passive: true });
            node.addEventListener("pointerdown", dropHolds, { passive: true });
            observer.observe(node, { childList: true, subtree: true });
            schedule();
          }),
          () =>
            Effect.sync(() => {
              observer.disconnect();
              if (frame !== 0) cancelAnimationFrame(frame);
              node.removeEventListener("keydown", onKeyDown);
              node.removeEventListener("copy", onCopy);
              node.removeEventListener("click", onClick, { capture: true });
              node.removeEventListener("scroll", schedule);
              node.removeEventListener("wheel", dropHolds);
              node.removeEventListener("pointerdown", dropHolds);
            }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            args = next;
            if (next.restore === null) restore = null;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

const SelectedRows = Schema.NullOr(Schema.Tuple([Schema.Number, Schema.Number]));

/**
 * apps/web's useSelectedRowIndices: the first and last piece a native selection in the list
 * covers, as it changes, or null without one.
 */
const MountSelectedRows = Mount.makeStream(
  "ChunkedMarkdownSelectedRows",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<typeof SelectedRows.Type>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const { ownerDocument } = node;
          let reported = "";
          const update = () => {
            const selection = ownerDocument.getSelection();
            const range =
              selection && !selection.isCollapsed && selection.rangeCount > 0
                ? selection.getRangeAt(0)
                : null;
            let first = Infinity;
            let last = -Infinity;
            if (range?.intersectsNode(node)) {
              for (const row of node.querySelectorAll(ROW_SELECTOR)) {
                if (!range.intersectsNode(row)) continue;
                first = Math.min(first, rowIndexOf(row));
                last = Math.max(last, rowIndexOf(row));
              }
            }
            const span: typeof SelectedRows.Type = first > last ? null : [first, last];
            const key = span === null ? "" : `${first}:${last}`;
            if (key === reported) return;
            reported = key;
            Queue.offerUnsafe(queue, span);
          };
          ownerDocument.addEventListener("selectionchange", update);
          return update;
        }),
        (update) =>
          Effect.sync(() => node.ownerDocument.removeEventListener("selectionchange", update)),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

const ChunkedMarkdownMessage = UiSchema.TaggedEnum({
  /** Find or a footnote or heading link needs this piece drawn and scrolled to. */
  RequestedPiece: { index: Schema.Number },
  ChangedSelectedRows: { rows: SelectedRows },
});

/** Renders a large Markdown file in pieces, as apps/web's ChunkedMarkdown. */
export const ChunkedMarkdown = Html.component({
  name: "ChunkedMarkdown",
  props: Schema.Struct({
    /** The file's text so far. */
    text: Schema.String,
    /** More of the file is still downloading: a spinner follows the last piece. */
    loading: Schema.Boolean,
    theme: Schema.Literals(["dark", "light"]),
    /** Workspace-relative links and images resolve against this checkout. */
    cwd: Schema.String,
    /** The file's folder, which its relative links and images resolve from. */
    baseDir: Schema.optional(Schema.String),
    threadId: Schema.optional(ThreadId),
    /** Names the file per environment and thread, so its reading position is kept. */
    positionKey: Schema.String,
    /** Bumped by each find shortcut the preview takes. */
    findRequest: Schema.Number,
    /** The keymap that names the find shortcut. */
    keybindings: Schema.optional(ResolvedKeybindingsConfig),
  }),
  model: Schema.Struct({
    /** Where the file was left last time, read once as it opens. */
    restore: Schema.NullOr(Position),
    scroll: Schema.NullOr(Schema.Struct({ index: Schema.Number, id: Schema.Number })),
    /** The pieces a selection covers, which stay drawn while it is dragged past them. */
    selectedRows: Schema.optional(SelectedRows),
  }),
  message: ChunkedMarkdownMessage,
  reads: {
    i18n: I18n,
    hostPaths: { provider: MarkdownHostPaths, optional: true },
  },
  restore: false,
}).make({
  init: ($) => ({ restore: savedPositions.get($.props.positionKey) ?? null, scroll: null }),
  update: {
    RequestedPiece: ($, { index }) =>
      $.evolve({ scroll: (scroll) => ({ index, id: (scroll?.id ?? 0) + 1 }) }),
    ChangedSelectedRows: ($, { rows }) => $.evolve({ selectedRows: rows }),
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const text = parsedText(props.positionKey, props.text, props.loading);
    const pieces = piecesOf(text);
    const shown: Pieces = {
      pieces,
      text,
      find: findRowsOf(pieces, props.cwd, h.reads.hostPaths?.windowsDrivePaths ?? undefined),
    };
    const count = pieces.length;
    const spinner = h.div
      .class("flex justify-center py-4")
      .children(Spinner(h, { size: 16, resolve: m }));
    // The list applies its first scroll target once, so wait for the saved piece to stream in.
    if (props.loading && model.restore !== null && model.restore.index >= count) return spinner;
    const keys = Array.from({ length: count }, (_, index) => String(index));
    const scrollTo =
      model.scroll !== null
        ? {
            target: VirtualList.ScrollTarget.Index({ index: model.scroll.index }),
            align: "start" as const,
            id: model.scroll.id,
          }
        : model.restore !== null
          ? {
              target: VirtualList.ScrollTarget.Index({
                index: Math.min(model.restore.index, Math.max(count - 1, 0)),
              }),
              align: "start" as const,
              id: "restored",
            }
          : undefined;
    const piece = (index: number) => {
      const item = pieces[index];
      if (item === undefined) return null;
      if (item.plainText !== undefined) {
        return h.pre
          .class("mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre")
          .children(item.plainText);
      }
      return ChatMarkdown(h, {
        key: `piece:${index}`,
        props: {
          markdown: item.source,
          html: item.html,
          theme: props.theme,
          className: "t3-words-markdown t3-chat-markdown mx-auto max-w-4xl px-6",
          findText: false,
          cwd: props.cwd,
          ...(props.baseDir ? { baseDir: props.baseDir } : {}),
          ...(props.threadId ? { threadId: props.threadId } : {}),
        },
      });
    };
    const list = VirtualList.Root(h, {
      props: {
        keys,
        itemSize: ((countLineBreaks(text) + 1) / Math.max(count, 1)) * ESTIMATED_LINE_PX,
        // apps/web keeps the selected pieces, and every piece between them, drawn: a selection
        // dragged past them would otherwise lose its start. While any of them shows, an overscan
        // as long as the selection reaches all of them.
        overscan: Math.max(
          2,
          model.selectedRows ? model.selectedRows[1] - model.selectedRows[0] + 1 : 0,
        ),
        initialCount: 3,
        dataset: props.positionKey,
        ...(scrollTo === undefined ? {} : { scrollTo }),
      },
      view: (virtualList) =>
        virtualList
          .viewport(
            h.div
              // Space scrolls the preview rather than typing into the composer.
              .attr("aria-keyshortcuts", "Space Shift+Space")
              // Keyboard scrolling only moves the focused element, and clicks keep Select All
              // inside the preview; F6 and opening the file (from the tree too) land here.
              .attr("tabindex", "-1")
              .attr("data-workspace-focus-default", "")
              .attr(FILE_CONTENT_FOCUS_ATTRIBUTE, "")
              .class("scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto outline-none")
              .onMount(
                MountChunkedScroller({
                  pieces: shown,
                  text: props.text,
                  positionKey: props.positionKey,
                  // A jump to a match or footnote replaces the place being restored.
                  restore: model.scroll === null ? model.restore : null,
                }).pipe(Mount.map((index) => ChunkedMarkdownMessage.RequestedPiece({ index }))),
              ),
          )
          .children(
            h.div
              .class("py-5")
              .onMount(
                MountSelectedRows({}).pipe(
                  Mount.map((rows) => ChunkedMarkdownMessage.ChangedSelectedRows({ rows })),
                ),
              )
              .children(
                VirtualList.List(h, virtualList).children(
                  virtualList.items.map((index) =>
                    VirtualList.Item(h, virtualList, { index, key: keys[index] ?? String(index) })
                      .attr("data-markdown-find-row", String(index))
                      .class("pb-5")
                      .children(piece(index)),
                  ),
                ),
              ),
            props.loading ? spinner : null,
          ),
    });
    return RenderedMarkdownFind(h, {
      key: `find:${props.positionKey}`,
      props: {
        request: props.findRequest,
        loading: props.loading,
        rows: shown.find,
        ...(props.keybindings ? { keybindings: props.keybindings } : {}),
      },
      slots: { content: h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(list) },
      onEmit: (event) => ChunkedMarkdownMessage.RequestedPiece({ index: event.row }),
    });
  },
});
