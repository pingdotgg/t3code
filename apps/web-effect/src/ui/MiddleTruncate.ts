import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { graphemeBounds } from "@t3tools/shared/graphemes";
import { textDirection } from "@t3tools/shared/textDirection";

/**
 * apps/web's MiddleTruncate: a long value keeps its end (a path's last segment, a branch's last
 * word) and loses its middle, with the ellipsis set flush against the tail.
 */
export function MiddleTruncate<Msg>(
  h: Html.H<Msg>,
  value: string,
  options: { readonly className?: string; readonly tail?: number } = {},
) {
  const direction = textDirection(value);
  // A head/tail split lays out left to right, so right-to-left text keeps one end-cut span.
  const raw = direction === "rtl" ? null : splitForMiddleTruncate(value, options.tail);
  const split = raw && collapseSegments(raw);
  const box = h.span
    .attr("title", value)
    .class(
      "inline-flex min-w-0 max-w-full overflow-hidden whitespace-nowrap",
      options.className ?? "",
    );
  return (split ? box.onMount(CopyWithoutSegmentBreak()) : box).children(
    split
      ? [
          // The tail carries the ellipsis so it sits flush; a CSS ellipsis leaves a ragged gap.
          h.span
            .key("head")
            .class("peer min-w-0 overflow-hidden whitespace-pre")
            .onMount(FitMiddleTruncateHead({ head: split.head }))
            .children(split.head),
          h.span
            .key("tail")
            .class("shrink-0 whitespace-pre peer-data-overflow:before:content-['…']")
            .children(split.tail),
        ]
      : // Keyed so the head's imperative clip is not reused.
        h.span.key("whole").class("min-w-0 truncate").attr("dir", direction).children(value),
  );
}

/**
 * The head and tail are flex items, so Chromium copies a line break between them. A selection
 * wholly inside the value has no other text to keep, so it copies as one run.
 */
export const CopyWithoutSegmentBreak = Mount.makeStream(
  "CopyWithoutSegmentBreak",
  {},
  (node: HTMLElement) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        const onCopy = (event: ClipboardEvent) => {
          const selection = node.ownerDocument.getSelection();
          if (selection?.rangeCount !== 1) return;
          const range = selection.getRangeAt(0);
          if (!node.contains(range.commonAncestorContainer)) return;
          const text = range.toString();
          if (!text || event.clipboardData === null) return;
          event.clipboardData.setData("text/plain", text);
          event.preventDefault();
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => node.addEventListener("copy", onCopy)),
          () => Effect.sync(() => node.removeEventListener("copy", onCopy)),
        );
      }),
    ),
);

/**
 * Fits the head to its box, now and whenever the box resizes: an overflowing head is cut after
 * its last whole character, clipping the partial glyph and sliding the tail over the slack.
 */
export const FitMiddleTruncateHead = Mount.makeStream(
  "FitMiddleTruncateHead",
  { args: { head: Schema.String } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            scheduleFit(node);
            // A pop-out's own window reports its resizes; the main window's reports them late.
            const observer = new (node.ownerDocument.defaultView ?? window).ResizeObserver(() =>
              scheduleFit(node),
            );
            observer.observe(node);
            return observer;
          }),
          (observer) => Effect.sync(() => observer.disconnect()),
        );
        // A new head can keep the same box size, so it is fitted again here, not only on resize.
        yield* Stream.runForEach(changes, () => Effect.sync(() => scheduleFit(node)));
      }),
    ),
);

// Fitting heads one by one forces a layout per row, since each read follows the previous
// head's write. Heads queued together fit in one microtask, still before paint: all reads, then
// all writes.
const pendingFits = new Set<HTMLElement>();

function scheduleFit(head: HTMLElement) {
  if (pendingFits.size === 0) queueMicrotask(fitPendingHeads);
  pendingFits.add(head);
}

function fitPendingHeads() {
  const heads = [...pendingFits].filter((head) => head.isConnected);
  pendingFits.clear();
  // Measure without the tail's ellipsis, which would keep a head that now fits overflowing.
  heads.forEach((head) => head.removeAttribute("data-overflow"));
  const overflowing = heads.map(
    (head) => head.scrollWidth > head.clientWidth && head.firstChild instanceof Text,
  );
  heads.forEach((head, index) => head.toggleAttribute("data-overflow", overflowing[index]));
  const slacks = heads.map((head, index) => (overflowing[index] ? measureSlack(head) : 0));
  heads.forEach((head, index) => {
    const slack = slacks[index] ?? 0;
    head.style.clipPath = slack > 0 ? `inset(-0.25em ${slack}px -0.25em 0)` : "";
    const tail = head.nextElementSibling;
    if (tail instanceof HTMLElement) tail.style.translate = slack > 0 ? `-${slack}px 0` : "";
  });
}

function measureSlack(head: HTMLElement) {
  const text = head.firstChild;
  if (!(text instanceof Text)) return 0;
  const range = document.createRange();
  // Range rects are visual, so an opening popup's scale shrinks them; measure in that space and
  // convert the slack back to layout pixels, since the scale ends without a resize.
  const { left, width } = head.getBoundingClientRect();
  const scale = width / head.clientWidth;
  if (!(scale > 0)) return 0;
  const widthTo = (end: number) => {
    range.setStart(text, 0);
    range.setEnd(text, end);
    return range.getBoundingClientRect().right - left;
  };
  let fits = 0;
  let over = text.length;
  while (over - fits > 1) {
    const mid = (fits + over) >> 1;
    if (widthTo(mid) <= width) fits = mid;
    else over = mid;
  }
  fits = snapToGraphemeStart(text.data, fits);
  return Math.max(0, width - widthTo(fits)) / scale;
}

// The segments render pre so the space at the cut survives, so collapse here what CSS would
// have (not \s: em and no-break spaces are kept). Split first, so the tail length still counts
// the raw value.
function collapseSegments(split: { readonly head: string; readonly tail: string }) {
  const collapse = (text: string) => text.replace(/[ \t\n\r\f]+/g, " ");
  const head = collapse(split.head).replace(/^ /, "");
  const tail = collapse(split.tail).replace(/ $/, "");
  return { head, tail: head.endsWith(" ") ? tail.replace(/^ /, "") : tail };
}

const DEFAULT_TAIL = 10;
const MAX_SEGMENT_TAIL = 16;
const MIN_WORD_TAIL = 4;
const WORD_BREAK = /[-_./]/;

/** apps/web's splitForMiddleTruncate: where `value` is cut, or null when it is short enough. */
export function splitForMiddleTruncate(
  value: string,
  tail?: number,
): { readonly head: string; readonly tail: string } | null {
  // Split by code point to avoid cutting surrogate pairs into broken glyphs.
  const chars = Array.from(value);
  let keep = tail ?? DEFAULT_TAIL;
  if (tail === undefined) {
    const slash = chars.lastIndexOf("/");
    if (slash > 0 && slash < chars.length - 1) {
      const segment = chars.length - slash - 1;
      keep = segment <= MAX_SEGMENT_TAIL ? segment : DEFAULT_TAIL;
    }
  }
  if (keep <= 0 || chars.length <= keep + 4) return null;
  let cut = chars.length - keep;
  const charAt = (index: number) => chars[index] ?? "";
  // Start an automatic tail on a word ("machine", not "er-machine"). A shorter tail is preferred
  // so the head stays readable; a longer one is the fallback.
  if (tail === undefined && !WORD_BREAK.test(charAt(cut - 1))) {
    const startsWord = (index: number) => WORD_BREAK.test(charAt(index - 1));
    let snapped = -1;
    for (let index = cut + 1; index <= chars.length - MIN_WORD_TAIL; index++) {
      if (startsWord(index)) {
        snapped = index;
        break;
      }
    }
    for (
      let index = cut - 1;
      snapped < 0 && index >= chars.length - MAX_SEGMENT_TAIL && index > 4;
      index--
    ) {
      if (startsWord(index)) snapped = index;
    }
    if (snapped > 0) cut = snapped;
  }
  const boundary = snapToGraphemeStart(value, chars.slice(0, cut).join("").length);
  if (boundary === 0) return null;
  return { head: value.slice(0, boundary), tail: value.slice(boundary) };
}

function snapToGraphemeStart(text: string, index: number) {
  // Printable ASCII has no multi-character clusters, so skip the segmenter for it.
  if (!/[^\x20-\x7E]/.test(text) || index >= text.length) return index;
  return graphemeBounds(text, index).start;
}
