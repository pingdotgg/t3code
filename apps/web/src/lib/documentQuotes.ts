import type { FileDiffMetadata } from "@pierre/diffs";
import { stageSnapshot, type CitationSnapshot } from "./citationSnapshots";
import { stageMessage } from "./messageSnapshot";
import { codeSnapshot, pdfSnapshot } from "./documentSnapshots";
import {
  MessageId,
  type AssistantCitation,
  type CitationSource,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { createAssistantTextSelector } from "@t3tools/shared/assistantCitations";
import { collectFindRuns, findRunRange } from "~/components/chat/threadFindHighlights";
import { useEffect, useRef, type RefObject } from "react";
import { readFileSelection } from "~/components/files/fileQuoteSelection";
import { fileContentRevision } from "~/components/files/fileContentRevision";
import { useStableCallback } from "~/hooks/useStableCallback";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "./assistantTextSelection";
import { observeSelectionActions } from "./selectionActions";
import { reportExternalSelection } from "./externalSelection";

type FileTarget = {
  thread: ScopedThreadRef;
  path: string;
  attachmentId?: string | undefined;
  contents?: string | undefined;
  revision?: string | null | undefined;
};
type DiffTarget = {
  thread: ScopedThreadRef;
  section: string;
  restoreSection: (section: string) => boolean;
  file: (host: Element) => { path: string; revision: string; diff: FileDiffMetadata } | undefined;
  reveal: (
    path: string,
    line: number,
    side: "deletions" | "additions",
    citation: AssistantCitation,
  ) => boolean;
};
type Target = FileTarget | DiffTarget;

function identity(target: Target) {
  if ("section" in target) return `diff:${target.section}`;
  return target.attachmentId ? `attachment:${target.attachmentId}` : `file:${target.path}`;
}

function lineOf(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-line]");
}

function extractLines(contents: string, line: number, count: number) {
  let row = 1;
  let start = line === 1 ? 0 : undefined;
  for (const match of contents.matchAll(/\r\n|\r|\n/g)) {
    if (row === line + count - 1) return contents.slice(start, match.index);
    if (++row === line) start = match.index + match[0].length;
  }
  return start === undefined ? undefined : contents.slice(start);
}

function codeSelection(element: HTMLElement, selection: Selection, target: Target) {
  const hosts = Array.from(element.querySelectorAll("diffs-container"));
  const shadowRoots = hosts.flatMap((host) => (host.shadowRoot ? [host.shadowRoot] : []));
  if (!shadowRoots.length) return null;
  const range = selection.getComposedRanges?.({ shadowRoots })[0] ?? selection.getRangeAt(0);
  if (range.collapsed) return null;
  const root = range.startContainer.getRootNode();
  if (
    !(root instanceof ShadowRoot) ||
    !shadowRoots.includes(root) ||
    root !== range.endContainer.getRootNode()
  )
    return null;
  const first = lineOf(range.startContainer);
  const last = lineOf(range.endContainer);
  const code = first?.closest("[data-code]");
  if (!first || !last || !code || last.closest("[data-code]") !== code) return null;
  const line = Number(first.dataset.line);
  const column = (row: Element, node: Node, offset: number) => {
    const before = element.ownerDocument.createRange();
    before.setStart(row, 0);
    before.setEnd(node, offset);
    return before.toString().length;
  };
  const rows = Array.from(code.querySelectorAll<HTMLElement>("[data-line]"));
  const selected = rows.slice(rows.indexOf(first), rows.indexOf(last) + 1);
  if (!selected.length) return null;
  const lines = selected.map((row) => (row.textContent ?? "").replace(/\r?\n$/, ""));
  const start = Math.min(column(first, range.startContainer, range.startOffset), lines[0]!.length);
  const tail = Math.min(column(last, range.endContainer, range.endOffset), lines.at(-1)!.length);
  // Use original line endings when the file is available, not Pierre's rendered LF.
  const original =
    !("section" in target) && target.contents !== undefined
      ? extractLines(target.contents, line, lines.length)
      : undefined;
  // A late render must never substitute bytes the user did not select.
  const visible = lines.join("\n");
  if (original !== undefined && original.replace(/\r\n?/g, "\n") !== visible) return null;
  const text = original ?? visible;
  const selector = createAssistantTextSelector(
    text,
    start,
    text.length - lines.at(-1)!.length + tail,
  );
  if (!selector) return null;
  const rectRange = element.ownerDocument.createRange();
  rectRange.setStart(range.startContainer, range.startOffset);
  rectRange.setEnd(range.endContainer, range.endOffset);
  const rect = rectRange.getBoundingClientRect();
  if ("section" in target) {
    const file = target.file(root.host);
    if (!file) return null;
    const side =
      code.hasAttribute("data-deletions") || first.dataset.lineType === "change-deletion"
        ? "deletions"
        : "additions";
    return {
      selector,
      rect,
      snapshot: codeSnapshot(rows, selected, start, tail, file.diff),
      source: {
        kind: "diff",
        path: file.path,
        revision: file.revision,
        region: side,
        line,
      } as const,
    };
  }
  return {
    selector,
    rect,
    snapshot: codeSnapshot(rows, selected, start, tail),
    source: { kind: "file", line } as const,
  };
}

export function captureDocumentQuote(element: HTMLElement, target: Target) {
  if (!("section" in target) && element.querySelector("[data-file-selection]")) {
    const contents = target.contents;
    if (contents === undefined) return null;
    const span = readFileSelection(element, contents);
    if (span) {
      const { start, end, lineStart, line, rows, selected, lineCount, rect, bounds, lineComment } =
        span;
      const selector = createAssistantTextSelector(
        contents.slice(lineStart, end),
        start - lineStart,
        end - lineStart,
      );
      if (!selector) return null;
      const citation: AssistantCitation = {
        version: 1,
        ...target.thread,
        messageId: MessageId.make(identity(target)),
        ...selector,
        prefix: "",
        suffix: "",
        source: {
          kind: "file",
          path: target.path,
          title: target.path,
          line,
          revision: fileContentRevision(contents),
        },
      };
      if (selected.length === lineCount + 1) {
        const tail = contents
          .slice(lineStart, end)
          .split(/\r\n|\r|\n/)
          .at(-1)!.length;
        const snapshot = codeSnapshot(rows, selected, start - lineStart, tail);
        if (snapshot) stageSnapshot(citation, snapshot);
      }
      return { citation, rect, bounds, lineComment };
    }
    if (element.querySelector('[data-file-selection="source"]')) return null;
  }
  const selection = element.ownerDocument.getSelection();
  if (!selection || selection.rangeCount !== 1) return null;
  const root = selection.anchorNode?.getRootNode();
  if (root === element.ownerDocument && !element.contains(selection.anchorNode)) return null;
  const rendered = "section" in target ? null : captureAssistantTextSelection(element, selection);
  let source: CitationSource;
  let snapshot: CitationSnapshot | undefined;
  let selector;
  let rect;
  if (rendered) {
    const { pdfPage, markdownFindRow } = rendered.source.dataset;
    if (pdfPage) {
      snapshot = pdfSnapshot(rendered.source, rendered.range);
      source = {
        kind: "pdf",
        page: Number(pdfPage),
        revision: rendered.source.dataset.pdfRevision,
      };
    } else if (markdownFindRow !== undefined)
      source = { kind: "file", region: `markdown:${markdownFindRow}` };
    else return null;
    selector = rendered.selector;
    rect = rendered.range.getBoundingClientRect();
  } else {
    const code = codeSelection(element, selection, target);
    if (!code) return null;
    ({ selector, rect, source, snapshot } = code);
  }
  if (!("section" in target)) {
    const revision =
      source.revision ??
      (target.contents === undefined ? target.revision : fileContentRevision(target.contents));
    source = { ...source, path: target.path, ...(revision ? { revision } : {}) };
  }
  const citation: AssistantCitation = {
    version: 1,
    ...target.thread,
    messageId: MessageId.make(identity(target)),
    ...selector,
    // Adjacent document text may contain secrets. Only copy the selected bytes.
    prefix: "",
    suffix: "",
    source: { ...source, title: source.path },
  };
  if (snapshot) stageSnapshot(citation, snapshot);
  else if (rendered && source.kind === "file")
    stageMessage(citation, rendered.source, rendered.range);
  const viewer = rendered?.source.closest("[data-quote-viewer]");
  const find = viewer?.parentElement?.querySelector('[role="search"]');
  const bounds = viewer?.getBoundingClientRect();
  if (bounds && find) {
    const top = Math.max(bounds.top, find.getBoundingClientRect().bottom);
    return {
      citation,
      rect,
      bounds,
      placementBounds: new DOMRect(
        bounds.left,
        top,
        bounds.width,
        Math.max(0, bounds.bottom - top),
      ),
    };
  }
  return { citation, rect, bounds };
}

// The panel can be hidden, loading, or virtualized when the link is clicked. Retry on
// committed viewer changes only, never on a timer that could fight user scrolling.
type Reveal = (citation: AssistantCitation) => boolean;
const viewers = new Set<Reveal>();
let pending:
  | {
      citation: AssistantCitation;
      restoring?: boolean;
      observer?: MutationObserver;
      finish: (found: boolean) => void;
    }
  | undefined;

function tryReveal() {
  const request = pending;
  if (!request) return;
  for (const viewer of viewers) {
    if (viewer(request.citation)) {
      request.finish(true);
      return;
    }
  }
}

export async function revealDocumentQuote(citation: AssistantCitation): Promise<boolean> {
  const source = citation.source;
  if (!source?.path || !["file", "pdf", "diff"].includes(source.kind)) return false;
  // Citation URLs are pasteable. Never turn a host path, a URI, or a traversal into a file read.
  const path = source.path;
  if (
    path.trim() !== path ||
    /[:\\\x00-\x1f]/.test(path) ||
    path.startsWith("~") ||
    /%(?:2e|2f|5c|25)/i.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return false;
  const thread = { environmentId: citation.environmentId, threadId: citation.threadId };
  const panels = useRightPanelStore.getState();
  pending?.finish(false);
  clearFileHighlight?.();
  if (source.kind === "diff") panels.open(thread, "diff");
  else if (citation.messageId.startsWith("attachment:")) {
    const surface = selectThreadRightPanelState(panels.byThreadKey, thread).surfaces.find(
      (entry) => entry.id === citation.messageId,
    );
    if (!surface) return false;
    panels.revealSurface(thread, surface.id);
  } else {
    if (citation.messageId !== `file:${source.path}`) return false;
    // Opening a stale line immediately would highlight unrelated code.
    panels.openFile(thread, source.path);
  }
  return new Promise((resolve) => {
    const timeout = setTimeout(() => finish(false), 5000);
    function finish(found: boolean) {
      clearTimeout(timeout);
      pending?.observer?.disconnect();
      pending = undefined;
      if (
        found &&
        source?.kind === "file" &&
        source.path &&
        source.line &&
        citation.messageId.startsWith("file:")
      ) {
        panels.openFile(thread, source.path, source.line);
      }
      resolve(found);
    }
    pending = { citation, finish };
    tryReveal();
  });
}

const jumps = new WeakMap<HTMLElement, (index: number) => boolean>();
export function useQuoteJump(ref: RefObject<HTMLElement | null>, jump: (index: number) => boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Register the mounted virtualizer with citation navigation.
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    jumps.set(node, jump);
    tryReveal();
    return () => {
      jumps.delete(node);
    };
  });
}

// Selectors count a whitespace run as one UTF-16 unit. Anchor the first non-space
// character, then restore any selected portion of the leading whitespace run.
function fileQuoteColumn(text: string, citation: AssistantCitation) {
  const leading = citation.text.length - citation.text.trimStart().length;
  let anchor = citation.start + (leading ? 1 : 0);
  for (const space of text.matchAll(/\s+/g)) {
    if (space.index >= anchor) break;
    anchor += space[0].length - 1;
  }
  const column = anchor - leading;
  if (column < 0 || !text.startsWith(citation.text, column)) return null;
  const selector = createAssistantTextSelector(text, column, column + citation.text.length);
  return selector?.start === citation.start && selector.end === citation.end ? column : null;
}

const FILE_HIGHLIGHT = "t3-file-citation";
let clearFileHighlight: (() => void) | undefined;

function highlightFileQuote(
  element: HTMLElement,
  line: number,
  column: number,
  text: string,
  quote: string,
) {
  if (typeof Highlight === "undefined" || !CSS.highlights) return;
  const lines = text.split(/\r\n?|\n/);
  const parts = quote.split(/\r\n?|\n/);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    `::highlight(${FILE_HIGHLIGHT}) { background-color: color-mix(in oklab, var(--primary, #ffc400) 40%, transparent); }`,
  );
  const highlight = new Highlight();
  CSS.highlights.set(FILE_HIGHLIGHT, highlight);
  let root: ShadowRoot | null = null;
  // The virtualizer may mount the row after navigation, then replace its syntax tokens.
  const paint = () => {
    const next = element.querySelector("diffs-container")?.shadowRoot ?? null;
    if (next !== root) {
      if (root) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
      root = next;
      if (root) {
        root.adoptedStyleSheets.push(sheet);
        observer.observe(root, { subtree: true, childList: true, characterData: true });
      }
    }
    highlight.clear();
    if (!root) return;
    for (const row of root.querySelectorAll<HTMLElement>("[data-code] [data-line]")) {
      const index = Number(row.dataset.line) - line;
      const part = parts[index];
      if (!part || row.textContent?.replace(/\r?\n$/, "") !== lines[index]) continue;
      const [run] = collectFindRuns(row);
      const range = run && findRunRange(run, index === 0 ? column : 0, part.length);
      if (range?.toString() === part) highlight.add(range);
    }
  };
  const observer = new MutationObserver(paint);
  observer.observe(element, { childList: true, subtree: true });
  paint();
  const clear = () => {
    clearTimeout(timeout);
    observer.disconnect();
    if (root) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
    CSS.highlights.delete(FILE_HIGHLIGHT);
    clearFileHighlight = undefined;
  };
  const timeout = setTimeout(clear, 5000);
  clearFileHighlight = clear;
}

function reveal(element: HTMLElement, target: Target, citation: AssistantCitation) {
  const source = citation.source;
  if (
    !source?.path ||
    target.thread.threadId !== citation.threadId ||
    target.thread.environmentId !== citation.environmentId ||
    !element.getClientRects().length
  )
    return false;
  if (identity(target) !== citation.messageId) {
    if (
      pending &&
      !pending.restoring &&
      "section" in target &&
      source.kind === "diff" &&
      citation.messageId.startsWith("diff:")
    ) {
      const request = pending;
      request.restoring = target.restoreSection(citation.messageId.slice(5));
    }
    return false;
  }
  if ("section" in target) {
    return (
      source.kind === "diff" &&
      !!source.line &&
      target.reveal(
        source.path,
        source.line,
        source.region === "deletions" ? "deletions" : "additions",
        citation,
      )
    );
  }
  if (source.path !== target.path || (source.kind !== "file" && source.kind !== "pdf"))
    return false;
  const contents = source.kind === "file" ? target.contents : undefined;
  if (contents !== undefined && source.revision !== fileContentRevision(contents)) {
    pending?.finish(false);
    return false;
  }
  if (source.line) {
    if (contents === undefined) return false;
    const text = extractLines(contents, source.line, citation.text.split(/\r\n?|\n/).length);
    const column = text === undefined ? null : fileQuoteColumn(text, citation);
    if (text === undefined || column === null) {
      pending?.finish(false);
      return false;
    }
    highlightFileQuote(element, source.line, column, text, citation.text);
    return true;
  }
  const index = source.page
    ? source.page - 1
    : Number(source.region?.match(/^markdown:(\d+)$/)?.[1]);
  if (!Number.isSafeInteger(index) || index < 0) return false;
  const row = element.querySelector<HTMLElement>(
    source.page ? `[data-pdf-page="${index + 1}"]` : `[data-markdown-find-row="${index}"]`,
  );
  if (row?.dataset.pdfRevision && row.dataset.pdfRevision !== source.revision) {
    pending?.finish(false);
    return false;
  }
  const range = row && resolveAssistantCitationRange(row, citation);
  if (range) {
    range.startContainer.parentElement?.scrollIntoView({ block: "center" });
    return true;
  }
  const viewer = element.querySelector<HTMLElement>("[data-quote-viewer]");
  if (viewer && pending && !pending.observer && jumps.get(viewer)?.(index)) {
    // A virtual jump is not proof of a match. Wait for PDF.js or the Markdown list
    // to mount the text and require a unique selector match in that page or chunk.
    pending.observer = new MutationObserver(tryReveal);
    pending.observer.observe(viewer, { childList: true, subtree: true, characterData: true });
  }
  return false;
}

export function useDocumentQuotes(target: Target | null) {
  const ref = useRef<HTMLDivElement>(null);
  const capture = useStableCallback(
    (element: HTMLElement) => target && captureDocumentQuote(element, target),
  );
  const navigate = useStableCallback(
    (citation: AssistantCitation) =>
      !!ref.current && !!target && reveal(ref.current, target, citation),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Retry an outstanding jump when the panel finishes loading.
  useEffect(() => {
    tryReveal();
  });
  return useStableCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    ref.current = element;
    viewers.add(navigate);
    const doc = element.ownerDocument;
    let active = false;
    const dismiss = () => {
      if (active) reportExternalSelection({ element, citation: null });
      active = false;
    };
    const actions = observeSelectionActions({
      element,
      getActionElement: () =>
        active ? doc.querySelector<HTMLElement>("[data-selection-actions]") : null,
      immediateMultiClick: true,
      restoreAfterScroll: true,
      onSelection: () => {
        const result = capture(element);
        if (!result) return dismiss();
        active = true;
        reportExternalSelection({ element, ...result });
      },
      onDismiss: dismiss,
    });
    element.addEventListener("keyup", actions.selectionChanged);
    doc.addEventListener("selectionchange", actions.selectionChanged);
    element.addEventListener("t3-citation-accepted", actions.cancel);
    return () => {
      ref.current = null;
      viewers.delete(navigate);
      element.removeEventListener("keyup", actions.selectionChanged);
      doc.removeEventListener("selectionchange", actions.selectionChanged);
      element.removeEventListener("t3-citation-accepted", actions.cancel);
      actions.dispose();
      dismiss();
    };
  });
}
