import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { classifyMarkdownImageSource } from "@t3tools/client-runtime/markdown-images";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import type { Nodes } from "hast";
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from "react";

import {
  decodeMarkdownFragmentId,
  legacyMarkdownFragmentId,
  markdownHeadingSlug,
  renderedMarkdownFragmentId,
  SANITIZED_FRAGMENT_PREFIX,
} from "~/components/chat/markdownFragments";
import { Spinner } from "~/components/ui/spinner";
import { useClientSettings } from "~/hooks/useSettings";
import { serverEnvironment } from "~/state/server";
import { type MarkdownExtensions, wordsHast } from "~/markdown/wordsHast";
import {
  type MarkdownFileLinkMeta,
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
} from "~/markdown-links";
import { FileMarkdownPreview, fileMarkdownBaseDir } from "./FileMarkdownPreview";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";
import { selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";
import { countLineBreaks } from "./fullFileText";
import {
  previewPositionKey,
  renderedMarkdownPositions,
  resolveRenderedLineTarget,
  resolveRenderedTopLine,
  sourcePreviewPositions,
  type MarkdownChunkLineRange,
  type RenderedMarkdownPosition,
} from "./previewPosition";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { chatMarkdownImageSource } from "@t3tools/shared/markdownHast";
import {
  isMarkdownFileLinkLabel,
  shouldRenderMarkdownImageAsFileLink,
} from "@t3tools/shared/markdownLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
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

interface LinkBase {
  readonly cwd: string;
  readonly dir: string;
  readonly homeDirectory?: string | undefined;
  readonly windowsDrivePaths?: boolean | undefined;
}

function plainText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" && node.type !== "root") return "";
  return node.children.map(plainText).join("");
}

/** The file a link, image or inline code span links to, as ChatMarkdown renders it as a chip. */
function fileChipMeta(node: Nodes, base: LinkBase): MarkdownFileLinkMeta | null {
  if (node.type !== "element") return null;
  if (node.tagName === "a" && typeof node.properties.href === "string") {
    const href = normalizeMarkdownLinkHrefKey(node.properties.href);
    return href ? resolveMarkdownFileLinkMeta(href, base.cwd, base.dir, base.homeDirectory) : null;
  }
  if (node.tagName === "code" && node.properties.dataInlineCode != null) {
    const meta = resolveInlineCodeFileLinkMeta(
      plainText(node),
      base.cwd,
      base.dir,
      base.homeDirectory,
    );
    // ChatMarkdown keeps inline `C:\x` as code on a host that cannot open drive paths.
    return base.windowsDrivePaths === false && meta && isWindowsDrivePath(meta.filePath)
      ? null
      : meta;
  }
  if (node.tagName === "img") {
    const source = chatMarkdownImageSource(node.properties);
    if (!source) return null;
    const image = classifyMarkdownImageSource(source.classifiedSrc, base.dir);
    return shouldRenderMarkdownImageAsFileLink(image, mediaKindFromPath(source.classifiedSrc))
      ? resolveMarkdownFileLinkMeta(source.authoredSrc, base.cwd, base.dir, base.homeDirectory)
      : null;
  }
  return null;
}

/**
 * The text ChatMarkdown shows for `markdown`, as find reads it from the DOM. Blocks are joined by
 * "\0", not whitespace, so query spaces never match across blocks. File chips are included; other
 * labels components add are missing, and a mounted piece's own count corrects that.
 */
export function renderedMarkdownText(
  markdown: string,
  math: boolean,
  base: LinkBase,
  extensions = NO_EXTENSIONS,
): string {
  const root = wordsHast(markdown, {
    math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions,
  });
  const chips = new Map<Nodes, MarkdownFileLinkMeta>();
  const collect = (node: Nodes) => {
    const meta = fileChipMeta(node, base);
    if (meta) chips.set(node, meta);
    if (node.type === "element" || node.type === "root") node.children.forEach(collect);
  };
  collect(root);
  const parentSuffixByPath = buildFileLinkParentSuffixByPath(
    [...chips.values()].map((meta) => meta.filePath),
  );
  const chipLabel = (meta: MarkdownFileLinkMeta) =>
    fileLinkLabel(
      {
        path: meta.filePath,
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        ...(meta.column !== undefined ? { column: meta.column } : {}),
        ...(meta.endLine !== undefined ? { endLine: meta.endLine } : {}),
      },
      parentSuffixByPath,
    );

  const blocks: string[] = [];
  let text = "";
  const flush = () => {
    if (text) blocks.push(text);
    text = "";
  };
  const visit = (node: Nodes, inPre: boolean, inLink = false) => {
    if (node.type === "text") {
      if (inPre) text += node.value;
      else {
        const value = node.value.replace(/[ \t\n\r\f]+/g, " ");
        text += text.endsWith(" ") && value.startsWith(" ") ? value.slice(1) : value;
      }
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    if (tag === "svg") return;
    // Text only screen readers get, such as the footnotes heading, is not shown, so find skips it.
    const className = node.type === "element" ? node.properties.className : undefined;
    if (Array.isArray(className) && className.includes("sr-only")) {
      flush();
      return;
    }
    const meta = chips.get(node);
    if (meta && node.type === "element") {
      if (tag === "img" && inLink) {
        // A chip inside a link would nest links, so ChatMarkdown shows the alt text instead.
        text += String(node.properties.alt ?? "") || meta.basename;
        return;
      }
      if (tag === "code" || tag === "img") {
        text += chipLabel(meta);
        return;
      }
      const href = String(node.properties.href);
      // Path, blank, and image-only labels are a chip; any other label is the link itself.
      if (isMarkdownFileLinkLabel(plainText(node), normalizeMarkdownLinkHrefKey(href))) {
        text += chipLabel(meta);
      } else {
        for (const child of node.children) visit(child, inPre, true);
      }
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.children) visit(child, inPre || tag === "pre", inLink || tag === "a");
    if (block) flush();
  };
  visit(root, false);
  flush();
  return blocks.join("\0");
}

// A piece's shown text for find and its fragment ids, parsed once. Splitting a file again makes
// new chunk and footnote objects, so entries for old text are dropped with them.
const findTextByPiece = new WeakMap<object, string>();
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
      node.type === "element" && HEADING_TAG.test(node.tagName) ? markdownHeadingSlug(node) : "";
    const derived =
      slug !== "" &&
      (id === slug || (id.startsWith(`${slug}-`) && /^\d+$/.test(id.slice(slug.length + 1))));
    fragments.push({ id, slug: derived ? slug : null });
  }
  for (const child of node.children) collectChunkFragments(child, fragments);
  return fragments;
}

type ChunkItem =
  | {
      readonly kind: "chunk";
      readonly index: number;
      readonly start: number;
      readonly startLine: number;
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
        for (const row of container.querySelectorAll<HTMLElement>("[data-markdown-find-row]")) {
          if (!range.intersectsNode(row)) continue;
          const index = Number(row.dataset.markdownFindRow);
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
  readonly capturePositionRef?: RefObject<(() => void) | null> | undefined;
}) {
  const { chunks, onTaskListChange } = props;
  const items: ChunkItem[] = [];
  const chunkRanges: MarkdownChunkLineRange[] = [];
  let start = 0;
  let lines = 0;
  for (const [index, chunk] of chunks.entries()) {
    const startLine = lines + 1;
    items.push({ kind: "chunk", index, start, startLine, chunk });
    chunkRanges.push({ index, startLine, lines: chunk.lines });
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
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const configAtom = serverEnvironment.configValueAtom(props.threadRef.environmentId);
  const homeDirectory = useAtomValue(configAtom, (config) => config?.homeDirectory);
  const windowsDrivePaths = useAtomValue(
    configAtom,
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  const positionKey = previewPositionKey(
    props.threadRef.environmentId,
    props.threadRef.threadId,
    props.cwd,
    props.relativePath,
  );
  const saved = renderedMarkdownPositions.get(positionKey);
  const needsSavedWait =
    props.loading === true &&
    saved !== undefined &&
    (saved.kind === "footnotes"
      ? true
      : saved.kind === "chunk"
        ? saved.index >= chunks.length
        : saved.line > lines);
  const [mountedKey, setMountedKey] = useState<string | null>(() =>
    needsSavedWait ? null : positionKey,
  );
  // The list applies its initial index once, so wait for the saved position to stream in before
  // mounting it, without unmounting a list that is already showing this file.
  const awaitingSaved = mountedKey !== positionKey && needsSavedWait;
  if (!awaitingSaved && mountedKey !== positionKey) {
    setMountedKey(positionKey);
  }
  const spinner = (
    <div className="flex justify-center py-4">
      <Spinner size="md" tone="muted" />
    </div>
  );
  if (awaitingSaved) return spinner;

  // Mirrors what renderItem shows for the piece; links resolve as FileMarkdownPreview's do.
  const linkBase: LinkBase = {
    cwd: props.cwd,
    dir: fileMarkdownBaseDir(props.cwd, props.relativePath),
    homeDirectory,
    windowsDrivePaths,
  };
  const findText = (row: number) => {
    const item = items[row];
    const piece = item?.kind === "footnotes" ? props.footnotes : item?.chunk;
    if (!item || !piece) return "";
    let text = findTextByPiece.get(piece);
    if (text !== undefined) return text;
    if (item.kind === "footnotes") {
      text = renderedMarkdownText(item.section.text, math, linkBase, CHUNK_FOOTNOTES_ONLY);
    } else if (item.chunk.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS) {
      text = item.chunk.text;
    } else {
      const prepared = prepareMarkdownChunk(
        item.chunk.text,
        item.index,
        props.definitions,
        props.footnotes,
      );
      text = renderedMarkdownText(
        maskMarkdownFrontmatter(prepared.text),
        math,
        linkBase,
        chunkExtensions(prepared.footnotesMode),
      );
    }
    findTextByPiece.set(piece, text);
    return text;
  };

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
        `[data-markdown-find-row="${index}"]`,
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

  const list = (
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
      {/* The panel keeps ChunkedMarkdown mounted across threads; keying remounts the list per file. */}
      <ChunkedMarkdownList
        key={positionKey}
        positionKey={positionKey}
        saved={saved}
        items={items}
        chunkRanges={chunkRanges}
        footnotesItemIndex={footnotesItemIndex}
        footnotesLine={resolveFootnoteStartLine(items, props.footnotes)}
        lines={lines}
        extraData={extraData}
        selectedRows={selectedRows}
        loading={props.loading}
        spinner={spinner}
        listRef={listRef}
        cwd={props.cwd}
        relativePath={props.relativePath}
        threadRef={props.threadRef}
        workspaceMutationId={props.workspaceMutationId}
        definitions={props.definitions}
        footnotes={props.footnotes}
        onTaskListChange={onTaskListChange}
        capturePositionRef={props.capturePositionRef}
      />
    </div>
  );

  return (
    <RenderedMarkdownFind
      fileKey={positionKey}
      content={chunks}
      rowCount={items.length}
      rowText={findText}
      loading={props.loading === true}
      showRow={(row) =>
        listRef.current?.scrollToIndex({ index: row, viewPosition: 0, animated: false })
      }
    >
      {list}
    </RenderedMarkdownFind>
  );
}

function resolveFootnoteStartLine(
  items: readonly ChunkItem[],
  footnotes: MarkdownFootnotes | undefined,
): number | undefined {
  const offset = footnotes?.definitionSpans[0]?.[0];
  if (offset === undefined) return undefined;
  for (const item of items) {
    if (item.kind !== "chunk") continue;
    const end = item.start + item.chunk.text.length;
    if (offset <= end) {
      return (
        item.startLine + countLineBreaks(item.chunk.text.slice(0, Math.max(0, offset - item.start)))
      );
    }
  }
  return undefined;
}

interface PendingLineSync {
  readonly line: number;
  index: number;
  appliedViewOffset: number;
  active: boolean;
}

function ChunkedMarkdownList(props: {
  readonly positionKey: string;
  readonly saved: RenderedMarkdownPosition | undefined;
  readonly items: readonly ChunkItem[];
  readonly chunkRanges: readonly MarkdownChunkLineRange[];
  readonly footnotesItemIndex: number | null;
  readonly footnotesLine: number | undefined;
  readonly lines: number;
  readonly extraData: string;
  readonly selectedRows: number[] | undefined;
  readonly loading?: boolean | undefined;
  readonly spinner: ReactElement;
  readonly listRef: RefObject<LegendListRef | null>;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly definitions: string;
  readonly footnotes?: MarkdownFootnotes | undefined;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
  readonly capturePositionRef?: RefObject<(() => void) | null> | undefined;
}) {
  const {
    items,
    chunkRanges,
    footnotesItemIndex,
    footnotesLine,
    listRef,
    positionKey,
    saved,
    onTaskListChange,
  } = props;
  const lineTarget =
    saved?.kind === "line" ? resolveRenderedLineTarget(chunkRanges, saved.line) : undefined;
  const initialScrollIndex =
    saved?.kind === "footnotes"
      ? {
          index: footnotesItemIndex ?? Math.max(items.length - 1, 0),
          viewPosition: 0,
          viewOffset: saved.viewOffset,
        }
      : saved?.kind === "chunk"
        ? {
            index: Math.min(saved.index, Math.max(chunkRanges.length - 1, 0)),
            viewPosition: 0,
            viewOffset: saved.viewOffset,
          }
        : lineTarget
          ? { index: lineTarget.index, viewPosition: 0, viewOffset: 0 }
          : undefined;
  const lineSyncRef = useRef<PendingLineSync | null>(
    saved?.kind === "line" && lineTarget
      ? {
          line: saved.line,
          index: lineTarget.index,
          appliedViewOffset: 0,
          active: true,
        }
      : null,
  );

  const applyMeasuredFraction = (sync: PendingLineSync, measuredSize: number): boolean => {
    if (measuredSize <= 0) return false;
    const resolved = resolveRenderedLineTarget(chunkRanges, sync.line);
    if (!resolved) return false;
    const indexChanged = resolved.index !== sync.index;
    const nextViewOffset =
      resolved.fraction <= 0 ? 0 : -Math.round(resolved.fraction * measuredSize);
    if (!indexChanged && Math.abs(nextViewOffset - sync.appliedViewOffset) <= 2) return false;
    sync.index = resolved.index;
    sync.appliedViewOffset = nextViewOffset;
    void listRef.current?.scrollToIndex({
      index: resolved.index,
      viewPosition: 0,
      viewOffset: nextViewOffset,
      animated: false,
    });
    return true;
  };

  const recordScrollPosition = (allowRefine: boolean) => {
    const list = listRef.current?.getState();
    if (!list) return;
    const sync = lineSyncRef.current;
    if (sync?.active) {
      const maxScroll = Math.max(0, list.contentLength - list.scrollLength);
      const targetScroll = Math.min(
        Math.max(0, list.positionAtIndex(sync.index) - sync.appliedViewOffset),
        maxScroll,
      );
      if (Math.abs(list.scroll - targetScroll) <= 4) {
        if (allowRefine) {
          const resolved = resolveRenderedLineTarget(chunkRanges, sync.line);
          const measured = resolved ? list.sizeAtIndex(resolved.index) : undefined;
          if (measured !== undefined) applyMeasuredFraction(sync, measured);
        }
        return;
      }
      sync.active = false;
      listRef.current?.cancelScroll();
    }
    const itemTop = list.positionAtIndex(list.start);
    const viewOffset = itemTop - list.scroll;
    const startItem = items[list.start];
    renderedMarkdownPositions.set(
      positionKey,
      startItem?.kind === "footnotes"
        ? { kind: "footnotes", viewOffset }
        : { kind: "chunk", index: list.start, viewOffset },
    );
    const line = resolveRenderedTopLine({
      chunks: chunkRanges,
      itemIndex: list.start,
      scroll: list.scroll,
      itemTop,
      itemSize: list.sizeAtIndex(list.start),
      estimatedLinePx: ESTIMATED_LINE_PX,
      footnotesLine,
    });
    if (line !== null) {
      sourcePreviewPositions.set(positionKey, { kind: "line", line });
    }
  };

  useImperativeHandle(props.capturePositionRef, () => () => recordScrollPosition(false));

  return (
    <LegendList<ChunkItem>
      ref={listRef}
      data={items}
      {...(initialScrollIndex && { initialScrollIndex })}
      onUserScroll={() => {
        if (lineSyncRef.current?.active) {
          lineSyncRef.current.active = false;
          listRef.current?.cancelScroll();
        }
      }}
      onItemSizeChanged={(info) => {
        const sync = lineSyncRef.current;
        if (!sync?.active) return;
        const resolved = resolveRenderedLineTarget(chunkRanges, sync.line);
        if (!resolved || info.index !== resolved.index) return;
        applyMeasuredFraction(sync, info.size);
      }}
      onScroll={() => recordScrollPosition(true)}
      extraData={props.extraData}
      {...(props.selectedRows && { alwaysRender: { indices: props.selectedRows } })}
      keyExtractor={(item) => (item.kind === "footnotes" ? "footnotes" : String(item.index))}
      estimatedItemSize={(props.lines / Math.max(items.length, 1)) * ESTIMATED_LINE_PX}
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
      ListFooterComponent={props.loading ? props.spinner : null}
      renderItem={({ item }) => {
        if (item.kind === "footnotes") {
          return (
            <div className="pb-5" data-markdown-find-row={item.index}>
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
            <div className="pb-5" data-markdown-find-row={item.index}>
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
          <div className="pb-5" data-markdown-find-row={item.index}>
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
  );
}
