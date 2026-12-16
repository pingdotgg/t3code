import type { ScopedThreadRef } from "@t3tools/contracts";
import type { Nodes } from "hast";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import {
  decodeMarkdownFragmentId,
  githubHeadingSlug,
  legacyMarkdownFragmentId,
  renderedMarkdownFragmentId,
  SANITIZED_FRAGMENT_PREFIX,
} from "~/components/chat/markdownFragments";
import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { wordsHast, type MarkdownExtensions } from "~/markdown/wordsHast";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { FileMarkdownPreview } from "./FileMarkdownPreview";
import { selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";
import { createPositionMemory, previewPositionKey } from "./previewPosition";
import {
  buildMarkdownFootnotesSection,
  findFootnoteRefChunkIndex,
  joinMarkdownChunks,
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  type MarkdownChunk,
  type MarkdownFootnotes,
  type MarkdownFootnotesSection,
  prepareMarkdownChunk,
} from "@t3tools/shared/markdownChunks";

const ESTIMATED_LINE_PX = 24;
const FOOTNOTE_TARGET_ID = /^fn-\d+$/;
const FOOTNOTE_REF_ID = /^fnref-(\d+)(?:-(\d+))?$/;

const CHUNK_FOOTNOTES_OMIT: MarkdownExtensions = { footnotes: "omit" };
const CHUNK_FOOTNOTES_OMIT_SEEDED: MarkdownExtensions = { footnotes: "omit-seeded" };
const CHUNK_FOOTNOTES_ONLY: MarkdownExtensions = { footnotes: "only" };
const NO_EXTENSIONS: MarkdownExtensions = {};

function chunkExtensions(footnotesMode: "omit" | "omit-seeded" | undefined) {
  if (footnotesMode === "omit-seeded") return CHUNK_FOOTNOTES_OMIT_SEEDED;
  if (footnotesMode === "omit") return CHUNK_FOOTNOTES_OMIT;
  return undefined;
}

const fragmentsByPiece = new WeakMap<object, readonly PieceFragment[]>();

/** An id a piece renders; `slug` is set when a heading's id was derived from its text. */
interface PieceFragment {
  readonly id: string;
  readonly slug: string | null;
}

const HEADING_TAG = /^h[1-6]$/;

export function collectChunkFragments(
  node: Nodes,
  fragments: PieceFragment[] = [],
): PieceFragment[] {
  if (node.type !== "element" && node.type !== "root") return fragments;
  const rawId = node.type === "element" ? node.properties.id : undefined;
  if (typeof rawId === "string") {
    const id = renderedMarkdownFragmentId(rawId);
    const slug =
      node.type === "element" && HEADING_TAG.test(node.tagName)
        ? githubHeadingSlug(hastPlainTextDeep(node))
        : "";
    const derived =
      slug !== "" &&
      (id === slug || (id.startsWith(`${slug}-`) && /^\d+$/.test(id.slice(slug.length + 1))));
    fragments.push({ id, slug: derived ? slug : null });
  }
  for (const child of node.children) collectChunkFragments(child, fragments);
  return fragments;
}

const savedPositions = createPositionMemory<{
  readonly index: number;
  readonly viewOffset: number;
}>();

type ChunkItem =
  | {
      readonly kind: "chunk";
      readonly index: number;
      readonly start: number;
      readonly chunk: MarkdownChunk;
    }
  | {
      readonly kind: "footnotes";
      readonly index: number;
      readonly section: MarkdownFootnotesSection;
    };

function findScopedFragmentTarget(
  container: HTMLElement,
  normalizedId: string,
): HTMLElement | null {
  for (const element of container.querySelectorAll<HTMLElement>("[id]")) {
    if (renderedMarkdownFragmentId(element.id) === normalizedId) return element;
  }
  return null;
}

/**
 * Numbers repeated heading slugs across the whole file, as a single render would, and
 * returns the piece holding the target with the id that piece rendered for it.
 */
export function findDocumentFragment(
  pieces: readonly { readonly index: number; readonly fragments: readonly PieceFragment[] }[],
  exactId: string,
  fallbackId: string,
) {
  const taken = new Set<string>();
  for (const { fragments } of pieces) {
    for (const fragment of fragments) {
      if (fragment.slug === null) taken.add(fragment.id);
    }
  }
  // Accept older fragment forms only if no heading or explicit id matches exactly.
  let fallback = null;
  const nextSuffix = new Map<string, number>();
  for (const { index, fragments } of pieces) {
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
      if (!fallback && fallbackId !== "" && legacyMarkdownFragmentId(id) === fallbackId) {
        fallback = { index, id: fragment.id };
      }
    }
  }
  return fallback;
}

export function chunkedMarkdownFragmentIds(href: string, hasDocumentFootnotes: boolean) {
  const decodedId = decodeMarkdownFragmentId(href);
  const fallbackId = legacyMarkdownFragmentId(decodedId);
  const isFootnoteTarget = hasDocumentFootnotes && FOOTNOTE_TARGET_ID.test(fallbackId);
  const refMatch =
    hasDocumentFootnotes && !isFootnoteTarget ? FOOTNOTE_REF_ID.exec(fallbackId) : null;
  // wordsHast adds the first prefix to footnote links and IDs; sanitization prefixes the IDs again.
  const id = isFootnoteTarget || refMatch ? SANITIZED_FRAGMENT_PREFIX + fallbackId : decodedId;
  return { decodedId, id, fallbackId, isFootnoteTarget, refMatch };
}

/**
 * Picks the piece and rendered id a link scrolls to. Footnote routes are claimed only when
 * the note or reference exists; otherwise the link may name an authored id that looks like one.
 */
export function findFragmentDestination(
  ids: ReturnType<typeof chunkedMarkdownFragmentIds>,
  footnotes: MarkdownFootnotes | undefined,
  footnotesItemIndex: number | null,
  getPieces: () => Parameters<typeof findDocumentFragment>[0],
): { readonly index: number; readonly id: string } | null {
  if (footnotes) {
    if (
      ids.isFootnoteTarget &&
      footnotesItemIndex !== null &&
      findFootnoteRefChunkIndex(footnotes, Number(ids.fallbackId.slice("fn-".length)), 1) !== null
    ) {
      return { index: footnotesItemIndex, id: ids.id };
    }
    if (ids.refMatch) {
      const occurrence = ids.refMatch[2] ? Number(ids.refMatch[2]) : 1;
      const index = findFootnoteRefChunkIndex(footnotes, Number(ids.refMatch[1]), occurrence);
      if (index !== null) return { index, id: ids.id };
    }
  }
  return findDocumentFragment(getPieces(), ids.decodedId, ids.fallbackId);
}

/**
 * The virtualized list mounts only some pieces, so a selection that holds all of it copies the
 * file's source in its place, keeping any selected text around it.
 */
function copyEnclosedMarkdown(event: ClipboardEvent, container: HTMLElement, markdown: string) {
  const list = container.firstElementChild;
  const { ownerDocument } = container;
  const selection = ownerDocument.getSelection();
  if (!list || !event.clipboardData || selection?.rangeCount !== 1) return;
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
  // wholly inside the list is left to the rendered pieces.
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
  // A rendered piece's own handler may already have written just its part.
  event.clipboardData.clearData();
  event.clipboardData.setData("text/plain", text);
}

// LegendList unmounts rows that leave its draw distance, which moves the start of a selection
// dragged past them. Keep the selected rows, and every row between them, mounted.
function useSelectedRowIndices(container: HTMLElement | null) {
  const [span, setSpan] = useState<readonly [number, number] | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange to track which rows a native selection covers
  useEffect(() => {
    if (!container) return;
    const { ownerDocument } = container;
    const update = () => {
      const selection = ownerDocument.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      let first = Infinity;
      let last = -Infinity;
      if (range?.intersectsNode(container)) {
        for (const row of container.querySelectorAll<HTMLElement>("[data-markdown-chunk-index]")) {
          if (!range.intersectsNode(row)) continue;
          const index = Number(row.dataset.markdownChunkIndex);
          first = Math.min(first, index);
          last = Math.max(last, index);
        }
      }
      setSpan((current) =>
        first > last
          ? null
          : current?.[0] === first && current[1] === last
            ? current
            : [first, last],
      );
    };
    ownerDocument.addEventListener("selectionchange", update);
    return () => {
      ownerDocument.removeEventListener("selectionchange", update);
      setSpan(null);
    };
  }, [container]);
  return span ? Array.from({ length: span[1] - span[0] + 1 }, (_, i) => span[0] + i) : undefined;
}

/** Renders Markdown pieces in a virtualized list; task offsets are file offsets. */
export function ChunkedMarkdown(props: {
  readonly chunks: readonly MarkdownChunk[];
  /** Link definitions from the whole file, so references resolve across pieces. */
  readonly definitions: string;
  /** Document-wide footnote metadata so references and definitions resolve across pieces. */
  readonly footnotes?: MarkdownFootnotes | undefined;
  /** Shows a spinner after the last chunk while more of the file streams in. */
  readonly loading?: boolean;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { chunks, onTaskListChange } = props;
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const items: ChunkItem[] = [];
  let start = 0;
  let lines = 0;
  for (const [index, chunk] of chunks.entries()) {
    items.push({ kind: "chunk", index, start, chunk });
    lines += chunk.lines;
    start += chunk.text.length + 1;
  }
  const footnotesSection = buildMarkdownFootnotesSection(props.definitions, props.footnotes);
  const footnotesItemIndex = footnotesSection !== null ? items.length : null;
  if (footnotesSection !== null) {
    items.push({ kind: "footnotes", index: items.length, section: footnotesSection });
  }
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const selectedRows = useSelectedRowIndices(container);
  const listRef = useRef<LegendListRef | null>(null);
  const positionKey = previewPositionKey(
    props.threadRef.environmentId,
    props.threadRef.threadId,
    props.cwd,
    props.relativePath,
  );
  const saved = savedPositions.get(positionKey);
  // The list applies its initial index once, so wait for the saved chunk to stream in.
  const awaitingSaved = props.loading && saved !== undefined && saved.index >= items.length;
  const spinner = (
    <div className="flex justify-center py-4">
      <Spinner size="md" tone="muted" />
    </div>
  );
  if (awaitingSaved) return spinner;

  const pieceFragments = (item: Extract<ChunkItem, { kind: "chunk" }>) => {
    let fragments = fragmentsByPiece.get(item.chunk);
    if (fragments) return fragments;
    const { text, footnotesMode } = prepareMarkdownChunk(
      item.chunk.text,
      item.index,
      props.definitions,
      props.footnotes,
    );
    fragments = collectChunkFragments(
      wordsHast(maskMarkdownFrontmatter(text), {
        math,
        breaks: false,
        escapeHtml: false,
        insights: false,
        extensions: chunkExtensions(footnotesMode) ?? NO_EXTENSIONS,
      }),
    );
    fragmentsByPiece.set(item.chunk, fragments);
    return fragments;
  };

  const handleFragmentClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    const container = containerRef.current;
    if (!container) return;

    const ids = chunkedMarkdownFragmentIds(href, Boolean(props.footnotes));
    if (!ids.id) return;

    // The clicked piece first: without shared footnotes each piece keeps its own section.
    // Heading ids restart per piece, so a heading found here may not be the one the link names.
    const piece = anchor.closest<HTMLElement>(".chat-markdown");
    // Mounted ids match the link as written, so an authored `id="fn-2"` wins over footnote routing.
    const local =
      (piece && findScopedFragmentTarget(piece, ids.decodedId)) ??
      findScopedFragmentTarget(container, ids.decodedId);
    if (local && !HEADING_TAG.test(local.tagName.toLowerCase())) {
      event.preventDefault();
      event.stopPropagation();
      local.scrollIntoView({ block: "start" });
      return;
    }

    const destination = findFragmentDestination(ids, props.footnotes, footnotesItemIndex, () =>
      items.flatMap((item) =>
        item.kind !== "chunk" || item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS
          ? []
          : [{ index: item.index, fragments: pieceFragments(item) }],
      ),
    );
    if (destination === null) {
      if (!local) return;
      event.preventDefault();
      event.stopPropagation();
      local.scrollIntoView({ block: "start" });
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const { index, id } = destination;
    const findMounted = () => {
      const row = containerRef.current?.querySelector<HTMLElement>(
        `[data-markdown-chunk-index="${index}"]`,
      );
      return row ? findScopedFragmentTarget(row, id) : null;
    };
    const mounted = findMounted();
    if (mounted) {
      mounted.scrollIntoView({ block: "start" });
      return;
    }
    void listRef.current
      ?.scrollToIndex({ index, viewPosition: 0, animated: false })
      .then(() => findMounted()?.scrollIntoView({ block: "start" }));
  };

  // Rows re-render only when this changes; a new workspace revision re-mints their images.
  const extraData = `${props.workspaceMutationId ?? ""}\0${
    props.footnotes
      ? `${props.definitions}\0${props.footnotes.stubs}\0${props.footnotes.definitions}\0${props.footnotes.chunkRefs.map((refs) => refs.join(",")).join("|")}`
      : props.definitions
  }`;

  return (
    <div
      ref={(node) => {
        containerRef.current = node;
        setContainer(node);
        if (!node) return;
        // Native Select All selects the whole page, so the copy event fires outside the preview.
        const { ownerDocument } = node;
        const copyWholeFile = (event: ClipboardEvent) =>
          copyEnclosedMarkdown(event, node, joinMarkdownChunks(chunks));
        ownerDocument.addEventListener("copy", copyWholeFile);
        return () => ownerDocument.removeEventListener("copy", copyWholeFile);
      }}
      className="flex min-h-0 flex-1 flex-col"
      onClickCapture={handleFragmentClickCapture}
      onKeyDown={selectRenderedContentOnSelectAll}
    >
      <LegendList<ChunkItem>
        // The panel keeps this mounted across threads; the initial index only applies on mount.
        key={positionKey}
        ref={listRef}
        data={items}
        {...(saved && {
          initialScrollIndex: {
            index: Math.min(saved.index, Math.max(items.length - 1, 0)),
            viewOffset: saved.viewOffset,
          },
        })}
        onScroll={() => {
          const list = listRef.current?.getState();
          if (!list) return;
          savedPositions.set(positionKey, {
            index: list.start,
            viewOffset: list.positionAtIndex(list.start) - list.scroll,
          });
        }}
        extraData={extraData}
        {...(selectedRows && { alwaysRender: { indices: selectedRows } })}
        keyExtractor={(item) => (item.kind === "footnotes" ? "footnotes" : String(item.index))}
        estimatedItemSize={(lines / Math.max(items.length, 1)) * ESTIMATED_LINE_PX}
        drawDistance={800}
        recycleItems={false}
        // Keyboard scrolling only moves the focused element, and clicks keep Select All inside
        // the preview; F6 and opening the file (from the tree too) land here.
        tabIndex={-1}
        aria-keyshortcuts="Space Shift+Space"
        data-workspace-focus-default
        data-file-content-focus
        className="h-full scrollbar-gutter-both outline-none"
        contentContainerClassName="py-5"
        ListFooterComponent={props.loading ? spinner : null}
        renderItem={({ item }) => {
          if (item.kind === "footnotes") {
            return (
              <div className="pb-5" data-markdown-chunk-index={item.index}>
                <FileMarkdownPreview
                  text={item.section.text}
                  cwd={props.cwd}
                  relativePath={props.relativePath}
                  threadRef={props.threadRef}
                  workspaceMutationId={props.workspaceMutationId}
                  className="mx-auto max-w-4xl px-6"
                  extensions={CHUNK_FOOTNOTES_ONLY}
                  onTaskListChange={
                    onTaskListChange &&
                    ((input) => {
                      const markerOffset = item.section.fileOffset(input.markerOffset);
                      if (markerOffset !== null) {
                        onTaskListChange({ markerOffset, checked: input.checked });
                      }
                    })
                  }
                />
              </div>
            );
          }
          if (item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
            return (
              <div className="pb-5" data-markdown-chunk-index={item.index}>
                {/* One block this long (a huge fence or HTML block) is too slow to parse. */}
                <pre className="mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre">
                  {item.chunk.text}
                </pre>
              </div>
            );
          }
          const prepared = prepareMarkdownChunk(
            item.chunk.text,
            item.index,
            props.definitions,
            props.footnotes,
          );
          return (
            <div className="pb-5" data-markdown-chunk-index={item.index}>
              <FileMarkdownPreview
                text={prepared.text}
                cwd={props.cwd}
                relativePath={props.relativePath}
                threadRef={props.threadRef}
                workspaceMutationId={props.workspaceMutationId}
                className="mx-auto max-w-4xl px-6"
                extensions={chunkExtensions(prepared.footnotesMode)}
                onTaskListChange={
                  onTaskListChange &&
                  ((input) =>
                    onTaskListChange({
                      markerOffset: item.start + input.markerOffset - prepared.offsetShift,
                      checked: input.checked,
                    }))
                }
              />
            </div>
          );
        }}
      />
    </div>
  );
}
