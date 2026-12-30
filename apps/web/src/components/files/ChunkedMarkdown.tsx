import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import { isMarkdownFileLinkLabel } from "@t3tools/shared/markdownLinks";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { createMarkdownSelectionMatcher } from "@t3tools/client-runtime/markdown-selection";
import type { Nodes, Root } from "hast";
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import {
  markdownFileChips,
  markdownImageFileLinkMeta,
  type MarkdownLinkBase,
} from "~/components/chat/markdownFileChips";
import { renderedMarkdownFragmentId } from "~/components/chat/markdownFragments";
import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { Spinner } from "~/components/ui/spinner";
import { type MarkdownFileLinkMeta, normalizeMarkdownLinkHrefKey } from "~/markdown-links";
import { serverEnvironment } from "~/state/server";
import {
  FileSelectionToolbar,
  resolveVisibleSelectionPlacement,
  type FileLineSelectionRange,
  type ResolvedFileSelection,
} from "./FileSelectionToolbar";
import type { ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";
import { FileMarkdownPreview, fileMarkdownBaseDir } from "./FileMarkdownPreview";
import { selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";
import { countLineBreaks } from "./fullFileText";
import { findMarkdownFragment, type MarkdownPiece } from "./markdownPieces";
import { createPositionMemory, previewPositionKey } from "./previewPosition";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";

const ESTIMATED_LINE_PX = 24;

/**
 * The text ChatMarkdown shows for `tree`, as find reads it from the DOM. Blocks are joined by
 * "\0", not whitespace, so query spaces never match across blocks. File chips are included; other
 * labels components add are missing, and a mounted piece's own count corrects that.
 */
export function renderedMarkdownText(tree: Root, base: MarkdownLinkBase): string {
  const chips = markdownFileChips(tree, base);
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
  const append = (raw: string, inPre: boolean) => {
    if (inPre) text += raw;
    else {
      const value = raw.replace(/[ \t\n\r\f]+/g, " ");
      text += text.endsWith(" ") && value.startsWith(" ") ? value.slice(1) : value;
    }
  };
  const visit = (node: Nodes, inPre: boolean, inLink = false, parentTag = "") => {
    if (node.type === "text") return append(node.value, inPre);
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    if (node.type === "element" && node.properties.dataMarkdownMath !== undefined) {
      const standalone = node.properties.dataMarkdownMath === "display" && parentTag !== "p";
      if (standalone) flush();
      const value = String(node.properties.dataThreadFindMath ?? "");
      for (const [index, part] of value.split("\u001e").entries()) {
        if (index > 0) flush();
        if (part) append(part, inPre);
      }
      if (standalone) flush();
      return;
    }
    if (tag === "svg") return;
    // Text only screen readers get, such as the footnotes heading, is not shown, so find skips it.
    const className = node.type === "element" ? node.properties.className : undefined;
    if (Array.isArray(className) && className.includes("sr-only")) {
      flush();
      return;
    }
    const meta = node.type === "element" ? chips.get(node) : undefined;
    if (meta && node.type === "element") {
      if (tag === "code" || tag === "img") {
        text += chipLabel(meta);
        return;
      }
      const href = String(node.properties.href);
      // Path, blank, and image-only labels are a chip; any other label is the link itself.
      if (isMarkdownFileLinkLabel(hastPlainTextDeep(node), normalizeMarkdownLinkHrefKey(href))) {
        text += chipLabel(meta);
      } else {
        for (const child of node.children) visit(child, inPre, true, tag);
      }
      return;
    }
    if (tag === "img" && inLink && node.type === "element") {
      const imageMeta = markdownImageFileLinkMeta(node, base);
      if (imageMeta) {
        // A chip inside a link would nest links, so ChatMarkdown shows the alt text instead.
        text += String(node.properties.alt ?? "") || imageMeta.basename;
        return;
      }
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.children)
      visit(child, inPre || tag === "pre", inLink || tag === "a", tag);
    if (block) flush();
  };
  visit(tree, false);
  flush();
  return blocks.join("\0");
}

// A piece's shown text for find, collected once per link base. Parsing a file again makes new
// trees, so entries for old text are dropped with them.
const findTextByTree = new WeakMap<Root, { readonly key: string; readonly text: string }>();

const savedPositions = createPositionMemory<{
  readonly index: number;
  readonly viewOffset: number;
}>();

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

function markdownSelection(
  matchSelection: ReturnType<typeof createMarkdownSelectionMatcher>,
  container: HTMLElement | null,
  text: string,
  loading: boolean,
): ResolvedFileSelection | null {
  const selection = container?.ownerDocument.getSelection();
  if (!container || !selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer) || !range.toString().trim()) return null;
  const placement = resolveVisibleSelectionPlacement(
    container.getBoundingClientRect(),
    Array.from(range.getClientRects()),
  );
  if (!placement) return null;

  // Select All selects the container itself. Its virtualized rows are only a window
  // into the file, and a download in progress doesn't have the final line yet.
  if (
    range.startContainer === container &&
    range.startOffset === 0 &&
    range.endContainer === container &&
    range.endOffset === container.childNodes.length
  ) {
    if (loading) return null;
    const endLine = countLineBreaks(text) + (/[\r\n]$/.test(text) ? 0 : 1);
    return { range: { startLine: 1, endLine }, placement };
  }

  const anchor = range.startContainer;
  const note = (anchor instanceof Element ? anchor : anchor.parentElement)?.closest(
    "[data-footnotes] li",
  );
  const runs: string[] = [];
  let previousChip: Element | null = null;
  let first = -1;
  let last = -1;
  for (const row of container.querySelectorAll("[data-markdown-find-row]")) {
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const chip = node.parentElement?.closest(".chat-markdown-file-link");
      if (chip) {
        if (chip === previousChip || !node.nodeValue?.trim()) continue;
        const selected = range.intersectsNode(chip);
        const copy = chip.getAttribute("data-markdown-copy");
        if (chip.closest("[data-footnotes] li") !== note || !copy?.startsWith("`")) {
          if (selected) return null;
          continue;
        }
        previousChip = chip;
        if (selected) {
          if (first < 0) first = runs.length;
          last = runs.length;
        }
        // The renderer regenerates delimiters and strips padding. Match the path
        // inside the original span, including unselected chips to disambiguate repeats.
        runs.push(copy.slice(1, -1).trim());
        continue;
      }
      if (
        node.parentElement?.closest(
          'button,svg,style,.sr-only,[aria-hidden="true"],[data-thread-find-ignore],[data-footnote-ref],[data-footnote-backref],[data-markdown-audio]',
        )
      )
        continue;
      if (node.parentElement?.closest("[data-footnotes] li") !== note) {
        if (range.intersectsNode(node) && node.nodeValue?.trim()) return null;
        continue;
      }
      for (const match of (node.nodeValue ?? "").matchAll(/[^\r\n]+/g)) {
        const value = match[0].trim();
        if (!value) continue;
        const start = match.index + match[0].indexOf(value);
        if (
          range.intersectsNode(node) &&
          (node !== range.startContainer || range.startOffset < start + value.length) &&
          (node !== range.endContainer || range.endOffset > start)
        ) {
          if (first < 0) first = runs.length;
          last = runs.length;
        }
        runs.push(value);
      }
    }
  }
  if (first < 0) return null;
  const match = matchSelection(text, runs, first, last, !!note);
  return match ? { range: match, placement } : null;
}

/** Renders a Markdown file's pieces in a virtualized list; task offsets are file offsets. */
export function ChunkedMarkdown(props: {
  /** The whole file, which copying all of it copies. */
  readonly text: string;
  readonly pieces: readonly MarkdownPiece[];
  /** Shows a spinner after the last piece while more of the file streams in. */
  readonly loading?: boolean;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly onQuoteSelection?: ((selection: ReadOnlySourceQuoteSelection) => void) | undefined;
  readonly onCommentSelection?: ((range: FileLineSelectionRange) => void) | undefined;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { text, pieces } = props;
  const [matchSelection] = useState(createMarkdownSelectionMatcher);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const selectedRows = useSelectedRowIndices(container);
  const listRef = useRef<LegendListRef | null>(null);
  const configAtom = serverEnvironment.configValueAtom(props.threadRef.environmentId);
  const homeDirectory = useAtomValue(configAtom, (config) => config?.homeDirectory);
  const windowsDrivePaths = useAtomValue(
    configAtom,
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  // Mirrors what renderItem shows for the piece; links resolve as FileMarkdownPreview's do.
  const linkBase: MarkdownLinkBase = {
    cwd: props.cwd,
    dir: fileMarkdownBaseDir(props.cwd, props.relativePath),
    homeDirectory,
    windowsDrivePaths,
  };
  const linkBaseKey = JSON.stringify([
    linkBase.cwd ?? null,
    linkBase.dir ?? null,
    linkBase.homeDirectory ?? null,
    linkBase.windowsDrivePaths ?? null,
  ]);
  const [findContent, setFindContent] = useState(() => ({ pieces, linkBaseKey }));
  if (findContent.pieces !== pieces || findContent.linkBaseKey !== linkBaseKey) {
    setFindContent({ pieces, linkBaseKey });
  }
  const positionKey = previewPositionKey(
    props.threadRef.environmentId,
    props.threadRef.threadId,
    props.cwd,
    props.relativePath,
  );
  const saved = savedPositions.get(positionKey);
  // The list applies its initial index once, so wait for the saved piece to stream in.
  const awaitingSaved = props.loading && saved !== undefined && saved.index >= pieces.length;
  const spinner = (
    <div className="flex justify-center py-4">
      <Spinner size="md" tone="muted" />
    </div>
  );
  if (awaitingSaved) return spinner;

  const findText = (row: number) => {
    const piece = pieces[row];
    if (!piece) return "";
    if (piece.plainText !== undefined) return piece.plainText;
    const tree = piece.findTree;
    const cached = findTextByTree.get(tree);
    if (cached?.key === linkBaseKey) return cached.text;
    const shown = renderedMarkdownText(tree, linkBase);
    findTextByTree.set(tree, { key: linkBaseKey, text: shown });
    return shown;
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
    const destination = findMarkdownFragment(pieces, href);
    if (destination === null) return;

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

  const list = (
    <div
      ref={(node) => {
        containerRef.current = node;
        setContainer(node);
        if (!node) return;
        // Native Select All selects the whole page, so the copy event fires outside the preview.
        const { ownerDocument } = node;
        const copyWholeFile = (event: ClipboardEvent) => copyEnclosedMarkdown(event, node, text);
        ownerDocument.addEventListener("copy", copyWholeFile);
        return () => ownerDocument.removeEventListener("copy", copyWholeFile);
      }}
      className="flex min-h-0 flex-1 flex-col"
      onClickCapture={handleFragmentClickCapture}
      onKeyDown={selectRenderedContentOnSelectAll}
    >
      <LegendList<MarkdownPiece>
        // The panel keeps this mounted across threads; the initial index only applies on mount.
        key={positionKey}
        ref={listRef}
        data={pieces}
        {...(saved && {
          initialScrollIndex: {
            index: Math.min(saved.index, Math.max(pieces.length - 1, 0)),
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
        // Rows re-render only when this changes; a new workspace revision re-mints their images.
        extraData={props.workspaceMutationId}
        {...(selectedRows && { alwaysRender: { indices: selectedRows } })}
        keyExtractor={(_piece, index) => String(index)}
        estimatedItemSize={
          ((countLineBreaks(text) + 1) / Math.max(pieces.length, 1)) * ESTIMATED_LINE_PX
        }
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
        renderItem={({ item, index }) => (
          <div className="pb-5" data-markdown-find-row={index}>
            {item.plainText === undefined ? (
              <FileMarkdownPreview
                piece={item}
                cwd={props.cwd}
                relativePath={props.relativePath}
                threadRef={props.threadRef}
                workspaceMutationId={props.workspaceMutationId}
                onTaskListChange={props.onTaskListChange}
              />
            ) : (
              <pre className="mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre">
                {item.plainText}
              </pre>
            )}
          </div>
        )}
      />
    </div>
  );

  return (
    <RenderedMarkdownFind
      fileKey={positionKey}
      content={findContent}
      rowCount={pieces.length}
      rowText={findText}
      loading={props.loading === true}
      showRow={(row) =>
        listRef.current?.scrollToIndex({ index: row, viewPosition: 0, animated: false })
      }
    >
      {list}
      {props.onQuoteSelection && (
        <FileSelectionToolbar
          container={container}
          resetKey={text}
          resolveSelection={() =>
            markdownSelection(matchSelection, container, text, props.loading === true)
          }
          onQuote={(range) => {
            props.onQuoteSelection?.({ ...range, contents: text });
            container?.ownerDocument.getSelection()?.removeAllRanges();
          }}
          {...(props.onCommentSelection ? { onComment: props.onCommentSelection } : {})}
        />
      )}
    </RenderedMarkdownFind>
  );
}
