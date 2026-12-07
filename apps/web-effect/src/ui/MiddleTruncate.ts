import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/**
 * apps/web's MiddleTruncate: a long value keeps its end (a path's last segment, a branch's last
 * word) and loses its middle, with the ellipsis set flush against the tail.
 */
export function MiddleTruncate<Msg>(
  h: Html.H<Msg>,
  value: string,
  options: { readonly className?: string; readonly tail?: number } = {},
) {
  const raw = splitForMiddleTruncate(value, options.tail);
  const split = raw && collapseSegments(raw);
  return h.span
    .attr("title", value)
    .class(
      "inline-flex min-w-0 max-w-full overflow-hidden whitespace-nowrap",
      options.className ?? "",
    )
    .children(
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
          h.span.key("whole").class("min-w-0 truncate").children(value),
    );
}

/**
 * Fits the head to its box, now and whenever the box resizes: an overflowing head is cut after
 * its last whole character, clipping the partial glyph and sliding the tail over the slack.
 */
export const FitMiddleTruncateHead = Mount.makeStream(
  "FitMiddleTruncateHead",
  { args: { head: Schema.String } },
  (node: HTMLElement) =>
    Stream.callback<never>(
      Effect.fnUntraced(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            scheduleFit(node);
            const observer = new ResizeObserver(() => scheduleFit(node));
            observer.observe(node);
            return observer;
          }),
          (observer) => Effect.sync(() => observer.disconnect()),
        );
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
  const left = head.getBoundingClientRect().left;
  const width = head.clientWidth;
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
  if (/[\uD800-\uDBFF]/.test(text.data[fits - 1] ?? "")) fits -= 1;
  return Math.max(0, width - widthTo(fits));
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
// Unicode 17 Indic_Conjunct_Break=Linker.
const INDIC_LINKER = /[्্્୍్്္្᩠᭄᮫꧀꫶\u{10A3F}\u{11133}\u{113D0}\u{1193E}\u{11A47}\u{11A99}\u{11F42}]/u;
let graphemes: Intl.Segmenter | undefined;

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
  // Never start the tail on a combining mark cut off its base letter.
  while (cut > 0 && /\p{M}/u.test(charAt(cut))) cut -= 1;
  // Regional indicators pair up from the start of their run, so an odd count before the cut
  // means it would split a flag.
  if (/\p{RI}/u.test(charAt(cut))) {
    let pairedIndicators = 0;
    while (/\p{RI}/u.test(charAt(cut - 1 - pairedIndicators))) pairedIndicators += 1;
    cut -= pairedIndicators % 2;
  }
  let boundary = chars.slice(0, cut).join("").length;
  if (INDIC_LINKER.test(value)) {
    graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const cluster = graphemes.segment(value).containing(boundary);
    if (cluster && cluster.index < boundary && INDIC_LINKER.test(cluster.segment)) {
      if (cluster.index === 0) return null;
      boundary = cluster.index;
    }
  }
  return { head: value.slice(0, boundary), tail: value.slice(boundary) };
}
