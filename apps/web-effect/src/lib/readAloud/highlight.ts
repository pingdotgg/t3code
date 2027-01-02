import type {
  ReadAloudHighlight,
  createReadAloudController,
} from "@t3tools/client-runtime/read-aloud";
import { fileLinkLabelParts } from "@t3tools/shared/fileLinks";
import {
  readAloudFileParts,
  readAloudShownText,
  readAloudSourceAtShown,
  spokenWordAt,
  type ReadAloudCue,
} from "@t3tools/shared/read-aloud";

import { isElementOfAnyWindow } from "../ownerWindow.ts";

type ReadAloudController = ReturnType<typeof createReadAloudController>;

/** Which way the word being read is scrolled out of view, if it is. */
export type ReadAloudAway = "above" | "below" | null;

const BLOCK_HIGHLIGHT = "t3-read-aloud-block";
const WORD_HIGHLIGHT = "t3-read-aloud-word";
const HOVER_HIGHLIGHT = "t3-read-aloud-hover";
/** Text a listener never hears: controls, icons, labels the UI adds, footnote links, and math markup. */
const UNSPOKEN_SELECTOR =
  "svg, button, [role=button], [data-thread-find-ignore], [aria-hidden=true], .katex, [data-footnote-ref], [data-footnote-backref], .sr-only";
/** A file chip. Read aloud says the ones marked spoken, as the name and lines in their label. */
const FILE_CHIP_SELECTOR = ".t3-chat-file-link";
const FILE_LABEL_SELECTOR = ".t3-chat-file-link-label";
/** After the user scrolls, following waits this long and for the word to be back in view. */
const FOLLOW_PAUSE_MS = 3_000;
/** Following holds still this long after the pointer lands on a word, so a click hits that word. */
const HOVER_HOLD_MS = 1_500;
/** The word stays in the middle of the timeline; leaving that band scrolls it to 40%. */
const FOLLOW_BAND = { top: 0.2, bottom: 0.8, target: 0.4 };
/** The elements read aloud as one block each. */
const SPEECH_BLOCK_SELECTOR = "p, li, h1, h2, h3, h4, h5, h6, tr, pre";
/** Elements that keep their own clicks: links, controls, code blocks, and math. */
const INTERACTIVE_SELECTOR =
  "a, button, input, textarea, select, summary, label, pre, [role=button], [role=link], [contenteditable=true], .katex";
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
/**
 * Rendered formulas, tinted whole through their element's background: a text highlight through
 * their SVG paints over the glyphs it crosses. `tagSpeechMath` marks them with their source range.
 */
const MATH_SELECTOR = "[data-speech-math-start]";
/** The timeline's scroller, which following scrolls. */
const SCROLLER_SELECTOR = "[data-thread-timeline]";
/** On the root while a reply is read aloud; the `::highlight` rules match only under it. */
const HIGHLIGHT_MARKER = "data-read-aloud-highlights";

/**
 * apps/web's readAloudHighlight: paints the block and word being read in the reply's rendered
 * markdown with CSS highlights, follows the word as it moves, and turns clicks on a reply being
 * read into jumps. One per controller; replies register their markdown element as a root.
 */
export function createReadAloudHighlight(controller: ReadAloudController) {
  const roots = new Map<string, HTMLElement>();
  let highlights: {
    readonly block: Highlight;
    readonly word: Highlight;
    readonly hover: Highlight;
  } | null = null;
  // The window painting the highlights: the one showing the reply being read.
  let registry: HighlightRegistry | undefined;
  let scroller: HTMLElement | null = null;
  let userScrolledAt: number | null = null;
  let hoveredAt: number | null = null;
  let readingId: string | null = null;
  let alignedBlock: { root: HTMLElement; start: number; element: HTMLElement } | null = null;
  // The word being read, for the player's way back to it.
  let readingRange: Range | null = null;
  let away: ReadAloudAway = null;
  let tinted: HTMLElement[] = [];
  const awayListeners = new Set<() => void>();
  const revealers = createRevealers();

  const setAway = (next: ReadAloudAway) => {
    if (next === away) return;
    away = next;
    for (const listener of awayListeners) listener();
  };

  const measureAway = () => {
    if (!readingId) return setAway(null);
    // Virtualized out of the DOM: it went the way it was last seen going.
    if (!readingRange || !scroller || !readingRange.startContainer.isConnected)
      return setAway(away ?? "below");
    const rect = readingRange.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    setAway(rect.bottom < view.top ? "above" : rect.top > view.bottom ? "below" : null);
  };

  const supported = () =>
    typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";

  const tint = (element: HTMLElement, level: "block" | "word") => {
    element.dataset.readAloud = level;
    tinted.push(element);
  };

  /** Adds `range` to `highlight` around the formulas in it, which get the block tint instead. */
  const addAroundMath = (highlight: Highlight, range: Range) => {
    const ancestor = range.commonAncestorContainer;
    const container = isElementOfAnyWindow(ancestor) ? ancestor : ancestor.parentElement;
    let rest = range.cloneRange();
    for (const formula of container?.querySelectorAll<HTMLElement>(MATH_SELECTOR) ?? []) {
      if (!range.intersectsNode(formula)) continue;
      rest.setEndBefore(formula);
      if (!rest.collapsed) highlight.add(rest);
      tint(formula, "block");
      rest = range.cloneRange();
      rest.setStartAfter(formula);
    }
    if (!rest.collapsed) highlight.add(rest);
  };

  /** The rendered formula whose words are spoken at markdown range `start`..`end`. */
  const formulaAt = (root: HTMLElement, start: number, end: number) => {
    for (const formula of root.querySelectorAll<HTMLElement>(MATH_SELECTOR)) {
      if (
        Number(formula.dataset.speechMathStart) < end &&
        Number(formula.dataset.speechMathEnd) > start
      )
        return formula;
    }
    return null;
  };

  // The hover underline shows as soon as a reply is being read, before its first word.
  const markReading = () => {
    const { id, status } = controller.getSnapshot();
    const reading = status !== "idle" && status !== "error";
    // Pop-outs mirror the main document's root attributes, but each window paints its own registry.
    document.documentElement.toggleAttribute(HIGHLIGHT_MARKER, reading);
    const next =
      reading && id ? roots.get(id)?.ownerDocument.defaultView?.CSS.highlights : undefined;
    if (!highlights || next === registry) return;
    registry?.delete(BLOCK_HIGHLIGHT);
    registry?.delete(WORD_HIGHLIGHT);
    registry?.delete(HOVER_HIGHLIGHT);
    registry = next;
    registry?.set(BLOCK_HIGHLIGHT, highlights.block);
    registry?.set(WORD_HIGHLIGHT, highlights.word);
    registry?.set(HOVER_HIGHLIGHT, highlights.hover);
  };

  const paint = () => {
    if (!highlights) return;
    const highlight = controller.getHighlight();
    highlights.block.clear();
    highlights.word.clear();
    for (const element of tinted) delete element.dataset.readAloud;
    tinted = [];
    if (!highlight) {
      readingId = null;
      alignedBlock = null;
      readingRange = null;
      highlights.hover.clear();
      watchScroller(null);
      measureAway();
      return;
    }
    if (highlight.id !== readingId) {
      readingId = highlight.id;
      userScrolledAt = null;
    }
    const root = roots.get(highlight.id);
    const found = root?.isConnected ? blockElement(root, highlight) : null;
    const block = found?.element;
    // A word spoken for a formula has no cue: the formula is tinted as one word.
    const formula =
      root?.isConnected && !highlight.word.cue
        ? formulaAt(root, highlight.word.start, highlight.word.end)
        : null;
    if (!block) {
      readingRange = null;
      if (formula) {
        tint(formula, "word");
        readingRange = document.createRange();
        readingRange.selectNode(formula);
        watchScroller(formula.closest<HTMLElement>(SCROLLER_SELECTOR));
        follow(readingRange);
      }
      return measureAway();
    }
    const text = found?.text ?? spokenText(block);
    const first = locate(text, highlight.block.first);
    const last = locate(text, highlight.block.last);
    const word = highlight.word.cue && locate(text, highlight.word.cue);
    // Marks set apart after the last word, as in "Prêt ?", are not in its cue; the tint covers
    // them, but not across a line break, which may start a nested item.
    const tail = last && /^(?:[^\S\n]*[,.;:!?…])+/.exec(text.value.slice(last.end))?.[0].length;
    let blockRange =
      first && last && first.start < last.end
        ? range(text, first.start, last.end + (tail || 0))
        : null;
    if (!blockRange) {
      blockRange = document.createRange();
      blockRange.selectNodeContents(block);
      // A list item's own words end where a block nested in it starts.
      const nested = found?.text && block.querySelector(SPEECH_BLOCK_SELECTOR);
      if (nested) blockRange.setEndBefore(nested);
    }
    addAroundMath(highlights.block, blockRange);
    const wordRange = word ? range(text, word.start, word.end) : null;
    if (wordRange) highlights.word.add(wordRange);
    const formulaRange = formula && document.createRange();
    if (formula && formulaRange) {
      tint(formula, "word");
      formulaRange.selectNode(formula);
    }
    watchScroller(block.closest<HTMLElement>(SCROLLER_SELECTOR));
    readingRange = wordRange ?? formulaRange ?? blockRange;
    follow(readingRange);
    measureAway();
  };

  /** The block's element, by markdown range then by text; a tight item's own words come with it. */
  const blockElement = (root: HTMLElement, highlight: ReadAloudHighlight) => {
    const { block } = highlight;
    let best: { element: HTMLElement; start: number } | null = null;
    for (const element of root.querySelectorAll<HTMLElement>("[data-speech-start]")) {
      const start = Number(element.dataset.speechStart);
      const end = Number(element.dataset.speechEnd);
      // Document order puts descendants after ancestors, so a tie goes to the inner one.
      if (start <= block.start && end >= block.end && (!best || start >= best.start))
        best = { element, start };
    }
    // Only a tight list item shows its own words bare, on its first line, before the blocks nested in
    // it; a loose one wraps them in paragraphs, and a quote or sublist has its own element.
    const markdown = controller.getReadingMarkdown(highlight.id);
    if (best && !markdown?.slice(best.start, block.start).includes("\n")) {
      const text = spokenText(best.element, true);
      if (text.value.trim()) return { element: best.element, text };
    }
    return { element: blockElementByText(root, highlight, best?.element) ?? best?.element };
  };

  /**
   * Words writes source positions only on list items, so other blocks are found by their text:
   * the innermost block in `scope` whose text holds the block's first and last words; inside a
   * ranged block, only the blocks no nearer range claims.
   */
  const blockElementByText = (root: HTMLElement, highlight: ReadAloudHighlight, scope = root) => {
    const { block } = highlight;
    if (
      alignedBlock?.root === root &&
      alignedBlock.start === block.start &&
      root.contains(alignedBlock.element)
    ) {
      return alignedBlock.element;
    }
    // A block shown only as math has no text to match; its formula is tinted instead.
    const { first: firstCue, last: lastCue } = block;
    if (!firstCue || !lastCue) return null;
    const candidates = [...scope.querySelectorAll<HTMLElement>(SPEECH_BLOCK_SELECTOR)]
      .filter((element) => !element.querySelector(SPEECH_BLOCK_SELECTOR))
      .filter((element) => scope === root || element.closest("[data-speech-start]") === scope)
      .map((element) => ({ element, text: spokenText(element) }));
    const matches = candidates.filter(({ text }) => {
      const first = locate(text, firstCue);
      const last = locate(text, lastCue);
      return first !== null && last !== null && first.start <= last.start;
    });
    // Cues tell words apart within a block. Align the whole reply when several blocks match.
    if (matches.length > 1) {
      const markdown = controller.getReadingMarkdown(highlight.id);
      if (markdown !== undefined) {
        const shown = spokenText(root);
        const mapping = readAloudShownText(markdown, shown.value, {
          math: root.querySelector(MATH_SELECTOR) !== null,
        })(highlight);
        const anchor = mapping.word ?? mapping.block;
        const target = anchor && point(shown, anchor.start, false);
        const element = target?.node.parentElement?.closest<HTMLElement>(SPEECH_BLOCK_SELECTOR);
        if (element && matches.some((match) => match.element === element)) {
          alignedBlock = { root, start: block.start, element };
          return element;
        }
      }
    }
    if (matches[0]) return matches[0].element;
    // A chip or rendered formula can show an end word differently from how it is
    // spoken; the block still starts or ends with the other one.
    const edge = (text: string) => text.trim().replace(/[^\p{L}\p{N}]+$/u, "");
    return (
      candidates.find(({ text }) => text.value.trimStart().startsWith(firstCue.text))?.element ??
      candidates.find(({ text }) => edge(text.value).endsWith(edge(lastCue.text)))?.element ??
      null
    );
  };

  /**
   * The markdown offset where reading from a point in message `id`'s rendered markdown starts,
   * such as a clicked word or the start of a selection, or null when the point maps to no spoken
   * word. The point's words are matched to the reply's. Words writes a source range only on some
   * blocks; when a block has one, a match outside it falls back to the block's start.
   */
  const sourceAt = (id: string, markdown: string, node: Node, offset: number) => {
    const root = roots.get(id);
    if (!root?.isConnected || !root.contains(node)) return null;
    const element = isElementOfAnyWindow(node) ? node : node.parentElement;
    const block = element?.closest<HTMLElement>(SPEECH_BLOCK_SELECTOR);
    const own =
      block && root.contains(block) && block.dataset.speechStart !== undefined
        ? { start: Number(block.dataset.speechStart), end: Number(block.dataset.speechEnd) }
        : null;
    const text = spokenText(root);
    const at = textOffset(text, node, offset);
    const from =
      at === null
        ? null
        : readAloudSourceAtShown(markdown, text.value, at, {
            math: root.querySelector(MATH_SELECTOR) !== null,
          });
    if (!own) return from;
    return from !== null && from >= own.start && from < own.end ? from : own.start;
  };

  /** The word under a pointer in message `id` while it is read aloud, as a DOM range. */
  const wordAtPoint = (id: string, event: MouseEvent) => {
    const target = event.target;
    if (
      !controller.isReading(id) ||
      !isElementOfAnyWindow(target) ||
      target.closest(INTERACTIVE_SELECTOR) ||
      target.closest(UNSPOKEN_SELECTOR)
    )
      return null;
    const root = roots.get(id);
    // A popped-out thread renders in another window's document, which owns its own coordinates.
    const caret = root && caretAt(root.ownerDocument, event.clientX, event.clientY);
    if (!caret || !isText(caret.node) || !root?.contains(caret.node)) return null;
    const { start, end } = spokenWordAt(caret.node.data, caret.offset);
    if (start === end) return null;
    const word = document.createRange();
    word.setStart(caret.node, start);
    word.setEnd(caret.node, end);
    // A caret lands on the nearest word even past the end of a line; only the word itself counts.
    const box = word.getBoundingClientRect();
    return event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom
      ? word
      : null;
  };

  const follow = (target: Range | null, force = false) => {
    if (!target || !scroller) return;
    if (!force && hoveredAt !== null && performance.now() - hoveredAt < HOVER_HOLD_MS) return;
    const rect = target.getClientRects()[0] ?? target.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const view = scroller.getBoundingClientRect();
    if (userScrolledAt !== null && !force) {
      if (performance.now() - userScrolledAt < FOLLOW_PAUSE_MS) return;
      // Never pull the user back; follow again once they bring the word into view themselves.
      if (rect.bottom < view.top || rect.top > view.bottom) return;
      userScrolledAt = null;
    }
    if (
      rect.top >= view.top + view.height * FOLLOW_BAND.top &&
      rect.bottom <= view.top + view.height * FOLLOW_BAND.bottom
    )
      return;
    scroller.scrollBy({
      top: rect.top - (view.top + view.height * FOLLOW_BAND.target),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };

  // The text moved under the pointer, so the hovered word may no longer be the one under it.
  const onScroll = () => {
    highlights?.hover.clear();
    measureAway();
  };
  const markUserScroll = () => {
    userScrolledAt = performance.now();
  };
  const markScrollKey = (event: KeyboardEvent) => {
    if (SCROLL_KEYS.has(event.key)) markUserScroll();
  };
  // Dragging the scrollbar targets the scroll element itself.
  const markScrollbarDrag = (event: PointerEvent) => {
    if (event.target === scroller) markUserScroll();
  };

  const watchScroller = (next: HTMLElement | null) => {
    if (next === scroller) return;
    scroller?.removeEventListener("wheel", markUserScroll);
    scroller?.removeEventListener("touchmove", markUserScroll);
    scroller?.removeEventListener("keydown", markScrollKey);
    scroller?.removeEventListener("pointerdown", markScrollbarDrag);
    scroller?.removeEventListener("scroll", onScroll);
    scroller = next;
    next?.addEventListener("scroll", onScroll, { passive: true });
    next?.addEventListener("wheel", markUserScroll, { passive: true });
    next?.addEventListener("touchmove", markUserScroll, { passive: true });
    next?.addEventListener("keydown", markScrollKey);
    next?.addEventListener("pointerdown", markScrollbarDrag);
  };

  return {
    /** Which way the word being read is scrolled out of view, if it is; virtualized away counts. */
    away: () => away,
    subscribeAway: (listener: () => void) => {
      awayListeners.add(listener);
      return () => {
        awayListeners.delete(listener);
      };
    },
    /** The timeline lends this a way to scroll a reply back in after virtualization dropped it. */
    setRevealer: revealers.add,
    /** Brings the word being read back into view and lets the thread follow it again. */
    returnToReading: () => {
      if (!readingId) return;
      userScrolledAt = null;
      if (readingRange?.startContainer.isConnected) follow(readingRange, true);
      else revealers.reveal(readingId);
    },
    /**
     * Registers the element that renders message `id`'s markdown. Rows mount and unmount as the
     * timeline virtualizes, so the highlight is painted again whenever the row returns.
     */
    root: (id: string, element: HTMLElement) => {
      if (!supported()) return () => {};
      if (!highlights) {
        highlights = { block: new Highlight(), word: new Highlight(), hover: new Highlight() };
        // Thread find paints over read aloud where they overlap.
        highlights.block.priority = -2;
        highlights.word.priority = -1;
        controller.subscribeHighlight(paint);
        controller.subscribe(markReading);
      }
      roots.set(id, element);
      if (controller.isReading(id)) markReading();
      paint();
      return () => {
        if (roots.get(id) === element) roots.delete(id);
      };
    },
    sourceAt,
    /** While message `id` is read aloud, marks the word under the pointer as one a click reads from. */
    hover: (id: string, event: MouseEvent) => {
      if (!highlights) return;
      const word = wordAtPoint(id, event);
      highlights.hover.clear();
      if (word) highlights.hover.add(word);
      hoveredAt = word ? performance.now() : null;
      const root = roots.get(id);
      if (root) root.style.cursor = word ? "pointer" : "";
    },
    clearHover: (id: string) => {
      highlights?.hover.clear();
      hoveredAt = null;
      const root = roots.get(id);
      if (root) root.style.cursor = "";
    },
    /**
     * While message `id` is read aloud, a plain click on one of its words reads from that word.
     * Clicks that select text, follow links, or use controls and code blocks keep their behavior.
     */
    jumpOnClick: (id: string, markdown: string, event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.detail > 1 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !controller.isReading(id) ||
        (event.view ?? window).getSelection()?.isCollapsed === false
      )
        return null;
      const target = event.target;
      if (!isElementOfAnyWindow(target) || target.closest(INTERACTIVE_SELECTOR)) return null;
      const word = wordAtPoint(id, event);
      if (word) {
        const from = sourceAt(id, markdown, word.startContainer, word.startOffset);
        if (from !== null) return controller.seek(id, from);
      }
      const block = target.closest<HTMLElement>(SPEECH_BLOCK_SELECTOR);
      const from = block ? sourceAt(id, markdown, block, 0) : null;
      return from === null ? null : controller.jump(id, from);
    },
  };
}

/**
 * The ways back to a reply virtualization dropped: one per mounted timeline, each revealing only
 * replies in its own thread, so a side chat's timeline never takes the main one's place.
 */
export function createRevealers() {
  const revealers = new Set<(id: string) => boolean>();
  return {
    add: (next: (id: string) => boolean) => {
      revealers.add(next);
      return () => {
        revealers.delete(next);
      };
    },
    reveal: (id: string) => {
      for (const reveal of revealers) if (reveal(id)) return true;
      return false;
    },
  };
}

/** Not `instanceof Text`: a popped-out thread's document makes text nodes of its own window. */
const isText = (node: Node): node is Text => node.nodeType === Node.TEXT_NODE;

function caretAt(document: Document, x: number, y: number) {
  if ("caretPositionFromPoint" in document) {
    const position = document.caretPositionFromPoint(x, y);
    return position && { node: position.offsetNode, offset: position.offset };
  }
  const legacy = (
    document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }
  ).caretRangeFromPoint?.(x, y);
  return legacy ? { node: legacy.startContainer, offset: legacy.startOffset } : null;
}

/** The text cues are searched in, and the stretch of a text node behind each piece of it. */
type SpokenText = {
  readonly value: string;
  readonly nodes: ReadonlyArray<{
    readonly node: Text;
    readonly at: number;
    readonly from: number;
    readonly length: number;
  }>;
};

/**
 * The stretches of a text node that are spoken. A file's chip or path holds its name and lines
 * among text that is not said, such as a folder or the chip's `L`, which no cue counts.
 */
function spokenParts(node: Text, block: HTMLElement) {
  const parent = node.parentElement;
  const chip = parent?.closest<HTMLElement>(FILE_CHIP_SELECTOR);
  if (chip && block.contains(chip))
    return "spokenFile" in chip.dataset && parent?.matches(FILE_LABEL_SELECTOR)
      ? fileLinkLabelParts(node.data)
      : [];
  const unspoken = parent?.closest(UNSPOKEN_SELECTOR);
  if (unspoken && block.contains(unspoken)) return [];
  const anchor = parent?.closest("a");
  const path =
    parent?.localName === "code" && !parent.closest("pre") && !(anchor && block.contains(anchor));
  return (path && readAloudFileParts(node.data)) || [{ start: 0, end: node.length }];
}

function spokenText(block: HTMLElement, own = false): SpokenText {
  const nodes: Array<SpokenText["nodes"][number]> = [];
  let value = "";
  let previous: Element | null = null;
  let broke = false;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // A raw `<br>` splits words with no whitespace between them, unless inside unspoken markup.
    if (!isText(node)) {
      if (
        node.nodeName === "BR" &&
        isElementOfAnyWindow(node) &&
        (!own || node.parentElement?.closest(SPEECH_BLOCK_SELECTOR) === block) &&
        !block.contains(node.closest(`${UNSPOKEN_SELECTOR}, ${FILE_CHIP_SELECTOR}`))
      )
        broke = true;
      continue;
    }
    // `own` reads a list item's own words, which end where a block nested in it starts.
    if (own && node.parentElement?.closest(SPEECH_BLOCK_SELECTOR) !== block) break;
    for (const [index, part] of spokenParts(node, block).entries()) {
      // Table cells and blocks render apart but hold no whitespace between them, which would run
      // "Edit" and "edit" together into one word no spoken word matches.
      const container = node.parentElement?.closest(`td, th, ${SPEECH_BLOCK_SELECTOR}`) ?? null;
      if ((broke || container !== previous) && value && !/\s$/.test(value)) value += "\n";
      else if (index) value += " ";
      broke = false;
      previous = container;
      nodes.push({ node, at: value.length, from: part.start, length: part.end - part.start });
      value += node.data.slice(part.start, part.end);
    }
  }
  return { value, nodes };
}

/** The offset in `text` of a DOM point, or of the first spoken text after it. */
function textOffset(text: SpokenText, node: Node, offset: number) {
  const at = document.createRange();
  at.setStart(node, offset);
  for (const entry of text.nodes) {
    if (entry.node === node && offset <= entry.from + entry.length)
      return entry.at + Math.max(offset - entry.from, 0);
    if (at.comparePoint(entry.node, 0) > 0) return entry.at;
  }
  return null;
}

/** The cue's place in the rendered text: its `occurrence`-th appearance, counted as the cue was. */
function locate(text: SpokenText, cue: ReadAloudCue | null) {
  if (!cue) return null;
  let at = text.value.indexOf(cue.text);
  for (let seen = 0; at !== -1 && seen < cue.occurrence; seen++)
    at = text.value.indexOf(cue.text, at + cue.text.length);
  return at === -1 ? null : { start: at, end: at + cue.text.length };
}

function point(text: SpokenText, offset: number, end: boolean) {
  for (let index = text.nodes.length - 1; index >= 0; index--) {
    const entry = text.nodes[index];
    if (entry && (entry.at < offset || (!end && entry.at === offset)))
      return { node: entry.node, offset: entry.from + Math.min(offset - entry.at, entry.length) };
  }
  return null;
}

function range(text: SpokenText, start: number, end: number) {
  const from = point(text, start, false);
  const to = point(text, end, true);
  if (!from || !to) return null;
  const result = document.createRange();
  result.setStart(from.node, from.offset);
  result.setEnd(to.node, to.offset);
  return result;
}
