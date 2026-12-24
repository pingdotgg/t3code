import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  buildMarkdownFootnotesSection,
  findFootnoteRefChunkIndex,
  joinMarkdownChunks,
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  type MarkdownFootnotesSection,
  prepareMarkdownChunk,
  splitMarkdown,
  type SplitMarkdown,
} from "@t3tools/shared/markdownChunks";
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
  decodeMarkdownFragmentId,
  findRenderedFragmentIn,
  fragmentHrefOf,
  isPlainClick,
  legacyMarkdownFragmentId,
  SANITIZED_FRAGMENT_PREFIX,
} from "../../lib/markdown/fragments.ts";
import {
  ChatMarkdown,
  markdownFindText,
  markdownFragments,
  type MarkdownFragment,
} from "../../lib/wordsMarkdown.ts";
import { MarkdownHostPaths } from "../../lib/markdown/serverOrigin.ts";
import { Spinner, VirtualList } from "../../ui/index.ts";
import { FILE_CONTENT_FOCUS_ATTRIBUTE } from "./editableFile.ts";
import { selectAllWithin } from "./openXml/workerClient.ts";
import { type FindRows, RenderedMarkdownFind } from "./RenderedMarkdownFind.ts";

// apps/web's ChunkedMarkdown: a large Markdown file split into pieces of about a screen each,
// drawn only while they are in or near view. Find counts the others from their text.

const ESTIMATED_LINE_PX = 24;
const FOOTNOTE_TARGET_ID = /^fn-\d+$/;
const FOOTNOTE_REF_ID = /^fnref-(\d+)(?:-(\d+))?$/;
const ROW_SELECTOR = "[data-markdown-find-row]";

type FootnoteMode = "omit" | "omit-seeded" | "only";

/** A piece to draw and the fragment id to scroll to inside it. */
interface Destination {
  readonly index: number;
  readonly id: string;
}

/** The file's pieces, with the trailing footnotes section when the file has one. */
interface Pieces {
  readonly split: SplitMarkdown;
  readonly footnotes: MarkdownFootnotesSection | null;
  /** The file's lines, which estimate a piece's height before it is drawn. */
  readonly lines: number;
  readonly find: FindRows;
  /**
   * The piece holding the fragment, drawn or not, and the id that piece draws for it: a single
   * render numbers repeated heading slugs across the whole file, but each piece numbers its own.
   */
  readonly documentFragment: (exactId: string, fallbackId: string) => Destination | null;
}

const PiecesSchema = Schema.declare(
  (input: unknown): input is Pieces =>
    typeof input === "object" && input !== null && "split" in input && "find" in input,
);

// Splitting a file takes about 40 ms per MB, so the last few files' pieces are kept.
const recentPieces: Array<{
  readonly text: string;
  readonly cwd: string;
  readonly windowsDrivePaths: boolean | undefined;
  readonly pieces: Pieces;
}> = [];
const MAX_RECENT_PIECES = 2;

function piecesOf(text: string, cwd: string, windowsDrivePaths: boolean | undefined): Pieces {
  const recent = recentPieces.find(
    (entry) =>
      entry.text === text && entry.cwd === cwd && entry.windowsDrivePaths === windowsDrivePaths,
  );
  if (recent) return recent.pieces;
  const split = splitMarkdown(text, undefined, { mathHtmlBlocks: true });
  const footnotes = buildMarkdownFootnotesSection(split.definitions, split.footnotes);
  const findText: Array<string | undefined> = [];
  // Mirrors what each row draws, parsed once.
  const rowText = (row: number) => {
    const known = findText[row];
    if (known !== undefined) return known;
    const chunk = split.chunks[row];
    let shown = "";
    if (chunk === undefined) {
      if (footnotes !== null && row === split.chunks.length) {
        shown = markdownFindText(footnotes.text, cwd, "only", windowsDrivePaths);
      }
    } else if (chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      shown = chunk.text;
    } else {
      const prepared = prepareMarkdownChunk(chunk.text, row, split.definitions, split.footnotes);
      shown = markdownFindText(prepared.text, cwd, prepared.footnotesMode, windowsDrivePaths);
    }
    findText[row] = shown;
    return shown;
  };
  const fragments: Array<ReadonlyArray<MarkdownFragment> | undefined> = [];
  const pieceFragments = (row: number, text: string) => {
    const known = fragments[row];
    if (known !== undefined) return known;
    const prepared = prepareMarkdownChunk(text, row, split.definitions, split.footnotes);
    const found = markdownFragments(prepared.text, prepared.footnotesMode);
    fragments[row] = found;
    return found;
  };
  const documentFragment = (exactId: string, fallbackId: string): Destination | null => {
    const drawn = split.chunks.flatMap((chunk, index) =>
      chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS
        ? []
        : [{ index, fragments: pieceFragments(index, chunk.text) }],
    );
    // Explicit ids anywhere in the file come before any slug is numbered.
    const taken = new Set(
      drawn.flatMap((piece) =>
        piece.fragments.flatMap((fragment) => (fragment.slug === null ? [fragment.id] : [])),
      ),
    );
    // Older fragment forms count only when no heading or explicit id matches exactly.
    let fallback: Destination | null = null;
    const nextSuffix = new Map<string, number>();
    for (const { index, fragments } of drawn) {
      for (const fragment of fragments) {
        let id = fragment.id;
        if (fragment.slug !== null) {
          let count = nextSuffix.get(fragment.slug) ?? 0;
          id = fragment.slug;
          while (taken.has(id)) {
            count += 1;
            id = `${fragment.slug}-${count}`;
          }
          nextSuffix.set(fragment.slug, count);
          taken.add(id);
        }
        if (id === exactId) return { index, id: fragment.id };
        if (fallback === null && fallbackId !== "" && legacyMarkdownFragmentId(id) === fallbackId) {
          fallback = { index, id: fragment.id };
        }
      }
    }
    return fallback;
  };
  const pieces: Pieces = {
    split,
    footnotes,
    lines: split.chunks.reduce((lines, chunk) => lines + chunk.lines, 0),
    find: { count: split.chunks.length + (footnotes === null ? 0 : 1), text: rowText },
    documentFragment,
  };
  recentPieces.unshift({ text, cwd, windowsDrivePaths, pieces });
  recentPieces.length = Math.min(recentPieces.length, MAX_RECENT_PIECES);
  return pieces;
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

/** apps/web's chunkedMarkdownFragmentIds: the ids a `#fragment` link can name. */
function fragmentIds(href: string, hasFootnotes: boolean) {
  const decodedId = decodeMarkdownFragmentId(href);
  const fallbackId = legacyMarkdownFragmentId(decodedId);
  const isFootnoteTarget = hasFootnotes && FOOTNOTE_TARGET_ID.test(fallbackId);
  const refMatch = hasFootnotes && !isFootnoteTarget ? FOOTNOTE_REF_ID.exec(fallbackId) : null;
  // Footnote links and ids carry the prefix once, and sanitizing prefixes the ids again.
  const id = isFootnoteTarget || refMatch ? SANITIZED_FRAGMENT_PREFIX + fallbackId : decodedId;
  return { decodedId, id, fallbackId, isFootnoteTarget, refMatch };
}

/**
 * Where the fragment is drawn, a footnote's or any other element's, such as a heading. A footnote
 * route is claimed only when its note or reference exists; else the link may name an authored id
 * that looks like one.
 */
function destinationOf(pieces: Pieces, ids: ReturnType<typeof fragmentIds>): Destination | null {
  const footnotes = pieces.split.footnotes;
  if (footnotes) {
    // Without shared footnotes each piece keeps its own section.
    if (
      ids.isFootnoteTarget &&
      pieces.footnotes !== null &&
      findFootnoteRefChunkIndex(footnotes, Number(ids.fallbackId.slice("fn-".length)), 1) !== null
    ) {
      return { index: pieces.split.chunks.length, id: ids.id };
    }
    if (ids.refMatch) {
      const occurrence = ids.refMatch[2] ? Number(ids.refMatch[2]) : 1;
      const index = findFootnoteRefChunkIndex(footnotes, Number(ids.refMatch[1]), occurrence);
      if (index !== null) return { index, id: ids.id };
    }
  }
  return pieces.documentFragment(ids.decodedId, ids.fallbackId);
}

const HEADING_TAG = /^h[1-6]$/i;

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

        // The reader scrolling first keeps the place they scrolled to.
        const dropRestore = () => {
          restore = null;
        };
        const onKeyDown = (event: KeyboardEvent) => {
          dropRestore();
          selectAllWithin(node, event);
        };
        const onCopy = (event: ClipboardEvent) => {
          const list = node.querySelector('[data-slot="virtual-list"]');
          if (list !== null) {
            copyEnclosedMarkdown(event, list, joinMarkdownChunks(args.pieces.split.chunks));
          }
        };
        const onClick = (event: MouseEvent) => {
          const href = fragmentHrefOf(event);
          if (href === null || !isPlainClick(event)) return;
          const ids = fragmentIds(href, Boolean(args.pieces.split.footnotes));
          if (!ids.id) return;
          // A target already drawn is the piece's own to scroll to, as any Markdown's link. Heading
          // ids restart per piece, so a drawn heading may not be the one the link names. Drawn ids
          // match the link as written, so an authored `id="fn-2"` wins over footnote routing.
          const anchor = event.target instanceof Element ? event.target : null;
          const piece = anchor?.closest(ROW_SELECTOR) ?? null;
          const local =
            (piece && findRenderedFragmentIn(piece, ids.decodedId)) ??
            findRenderedFragmentIn(node, ids.decodedId);
          if (local && !HEADING_TAG.test(local.tagName)) return;
          const destination = destinationOf(args.pieces, ids);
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
            node.addEventListener("wheel", dropRestore, { passive: true });
            node.addEventListener("pointerdown", dropRestore, { passive: true });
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
              node.removeEventListener("wheel", dropRestore);
              node.removeEventListener("pointerdown", dropRestore);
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
    hostPaths: { owner: MarkdownHostPaths, optional: true },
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
    const pieces = piecesOf(
      props.text,
      props.cwd,
      h.reads.hostPaths?.windowsDrivePaths ?? undefined,
    );
    const { split } = pieces;
    const count = pieces.find.count;
    const spinner = h.div
      .class("flex justify-center py-4")
      .children(Spinner(h, { size: 16, resolve: m }));
    // The list applies its first scroll target once, so wait for the saved piece to stream in.
    if (props.loading && model.restore !== null && model.restore.index >= count) return spinner;
    const keys = Array.from({ length: count }, (_, index) =>
      index < split.chunks.length ? String(index) : "footnotes",
    );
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
      const markdown = (text: string, footnotes: FootnoteMode | undefined) =>
        ChatMarkdown(h, {
          key: `piece:${keys[index]}`,
          props: {
            markdown: text,
            theme: props.theme,
            className: "t3-words-markdown t3-chat-markdown mx-auto max-w-4xl px-6",
            findText: false,
            cwd: props.cwd,
            ...(props.baseDir ? { baseDir: props.baseDir } : {}),
            ...(props.threadId ? { threadId: props.threadId } : {}),
            ...(footnotes ? { footnotes } : {}),
          },
        });
      const chunk = split.chunks[index];
      if (chunk === undefined) {
        return pieces.footnotes === null ? null : markdown(pieces.footnotes.text, "only");
      }
      if (chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
        // One block this long (a huge fence or HTML block) is too slow to parse.
        return h.pre
          .class("mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre")
          .children(chunk.text);
      }
      const prepared = prepareMarkdownChunk(chunk.text, index, split.definitions, split.footnotes);
      return markdown(prepared.text, prepared.footnotesMode);
    };
    const list = VirtualList.Root(h, {
      props: {
        keys,
        itemSize: (pieces.lines / Math.max(count, 1)) * ESTIMATED_LINE_PX,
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
                  pieces,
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
        rows: pieces.find,
        ...(props.keybindings ? { keybindings: props.keybindings } : {}),
      },
      slots: { content: h.div.class("flex min-h-0 min-w-0 flex-1 flex-col").children(list) },
      onEmit: (event) => ChunkedMarkdownMessage.RequestedPiece({ index: event.row }),
    });
  },
});
