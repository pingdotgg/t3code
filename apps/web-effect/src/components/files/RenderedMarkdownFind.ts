import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { msg } from "gt-i18n";
import { ChevronDown, ChevronUp, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  findStepFromShortcut,
  resolveShortcutCommand,
} from "../../lib/keybindings.ts";
import {
  collectFindRuns,
  findMatchRect,
  type FindRun,
  findRunRange,
  revealFolded,
  splitMathRange,
} from "../../lib/findRuns.ts";
import { resolveFindMath } from "../../lib/markdown/findMath.ts";
import { Button, InputGroup, LucideIcon } from "../../ui/index.ts";
import {
  EMPTY_FIND_SEARCH,
  findCountAt,
  type FindSearch,
  stepFindMatch,
  withActiveFindMatch,
} from "./RenderedMarkdownFind.logic.ts";

// apps/web's RenderedMarkdownFind: Cmd/Ctrl+F over a rendered Markdown file. Each searchable row
// is an element with `data-markdown-find-row`. A file drawn whole is one row; a large file's
// pieces are rows, counted from their text while they are outside the DOM.

const ROW_SELECTOR = "[data-markdown-find-row]";
// Counting rows outside the DOM yields to the page this often.
const SLICE_MS = 8;
// A revealed match keeps this distance from the scroller's edges.
const REVEAL_MARGIN_PX = 24;
// Blink rebuilds every registered range on a DOM or style change, and one letter in a large code
// fence matches tens of thousands of times. A row with more matches shows only the active one.
const MAX_PAINTED_PER_ROW = 2000;
// Up to this many matches, the first one in view is found exactly. Above it, by bisection.
const MAX_SCANNED_FOR_VIEW = 64;

const FindMatch = Schema.Struct({ row: Schema.Number, occurrence: Schema.Number });

/** Rows that can be outside the DOM: how many, and the shown text of each. */
export interface FindRows {
  readonly count: number;
  /** Names what the rows' text was read from; a new key counts them again. */
  readonly key: string;
  readonly text: (row: number) => string;
}
const FindRowsSchema = Schema.declare(
  (input: unknown): input is FindRows =>
    typeof input === "object" &&
    input !== null &&
    "count" in input &&
    "key" in input &&
    "text" in input,
);

const countRows = Effect.fn("RenderedMarkdownFind.countRows")(function* (
  rows: FindRows,
  query: string,
) {
  const counts: Array<number> = [];
  let sliceEnd = performance.now() + SLICE_MS;
  for (let row = 0; row < rows.count; row++) {
    if (performance.now() > sliceEnd) {
      yield* Effect.yieldNow;
      sliceEnd = performance.now() + SLICE_MS;
    }
    counts.push(countThreadSearchOccurrences(rows.text(row), query));
  }
  return counts;
});

/** One mounted row's matches. No object per match: a dense row has too many. */
interface RowMatches {
  readonly runs: ReadonlyArray<FindRun>;
  /** Each match's offset in the text of its run. */
  readonly offsets: Int32Array;
  /** Each match's length, as whitespace in the query matches any run of it. */
  readonly lengths: Int32Array;
  /** The index of each run's first match, then the row's match count. */
  readonly runStarts: Int32Array;
  /** The registered text ranges of the row's matches; none when there are too many. */
  readonly painted: ReadonlyArray<Range>;
  /** Typeset formulas the row's painted matches touch, which take a tint instead. */
  readonly paintedMath: ReadonlySet<HTMLElement>;
}

function matchRange(
  matches: Pick<RowMatches, "runs" | "offsets" | "lengths" | "runStarts">,
  index: number,
): Range | null {
  // The last run that starts at or before the match.
  let low = 0;
  let high = matches.runs.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if ((matches.runStarts[mid] ?? 0) <= index) low = mid;
    else high = mid - 1;
  }
  const run = matches.runs[low];
  return run ? findRunRange(run, matches.offsets[index] ?? 0, matches.lengths[index] ?? 0) : null;
}

function indexRowMatches(row: Element, query: string): RowMatches {
  resolveFindMath(row);
  const runs = collectFindRuns(row, true, true);
  const foundLengths = runs.map((): Array<number> => []);
  const found = runs.map((run, index) =>
    findThreadSearchOccurrences(run.text, query, foundLengths[index]),
  );
  const runStarts = new Int32Array(runs.length + 1);
  for (const [index, offsets] of found.entries()) {
    runStarts[index + 1] = (runStarts[index] ?? 0) + offsets.length;
  }
  const offsets = new Int32Array(runStarts[runs.length] ?? 0);
  const lengths = new Int32Array(offsets.length);
  for (const [index, runOffsets] of found.entries()) {
    offsets.set(runOffsets, runStarts[index]);
    lengths.set(foundLengths[index] ?? [], runStarts[index]);
  }
  const painted: Array<Range> = [];
  const paintedMath = new Set<HTMLElement>();
  if (offsets.length <= MAX_PAINTED_PER_ROW) {
    for (let index = 0; index < offsets.length; index++) {
      const range = matchRange({ runs, offsets, lengths, runStarts }, index);
      if (range === null) continue;
      const parts = splitMathRange(range);
      painted.push(...parts.text);
      for (const element of parts.math) paintedMath.add(element);
    }
  }
  return { runs, offsets, lengths, runStarts, painted, paintedMath };
}

/** The first match whose bottom is below `top`, or the match count when there is none. */
function firstMatchBelow(row: Element, matches: RowMatches, top: number): number {
  const count = matches.offsets.length;
  const isBelow = (index: number) => {
    const range = matchRange(matches, index);
    return range !== null && findMatchRect(range, row).bottom > top;
  };
  if (count <= MAX_SCANNED_FOR_VIEW) {
    for (let index = 0; index < count; index++) if (isBelow(index)) return index;
    return count;
  }
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (isBelow(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// File searches in the same window share registrations but remove only their own ranges. The
// names differ from thread find's, so closing one search never clears another. A popped-out chat
// paints its own window's highlights.
function fileFindHighlights(doc: Document) {
  const view = doc.defaultView;
  const highlights = view?.CSS.highlights;
  if (!highlights || !view?.Highlight) return null;
  const register = (name: string, priority: number) => {
    const existing = highlights.get(name);
    if (existing) return existing;
    const highlight = new view.Highlight();
    highlight.priority = priority;
    highlights.set(name, highlight);
    return highlight;
  };
  // The active match is in both, and must show as active.
  return { all: register("t3-file-find", 0), active: register("t3-file-find-active", 1) };
}

/** Scrolls every scroller around a match, such as the file and a wide code block, to show it. */
function scrollRangeIntoView(range: Range, surface: HTMLElement) {
  for (
    let element =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
    element && element !== surface;
    element = element.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(element);
    const scrollsY = /auto|scroll/.test(overflowY) && element.scrollHeight > element.clientHeight;
    const scrollsX = /auto|scroll/.test(overflowX) && element.scrollWidth > element.clientWidth;
    if (!scrollsY && !scrollsX) continue;
    const match = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (
      scrollsY &&
      (match.top < box.top + REVEAL_MARGIN_PX || match.bottom > box.bottom - REVEAL_MARGIN_PX)
    ) {
      element.scrollTop += match.top - box.top - box.height / 3;
    }
    if (scrollsX && (match.left < box.left || match.right > box.right)) {
      element.scrollLeft += match.left - box.left - box.width / 3;
    }
  }
}

/**
 * What the surface reports: each mounted row's match count and the first match in view, or that
 * the active match is in a row outside the DOM.
 */
type Measured =
  | {
      readonly _tag: "measured";
      readonly query: string;
      readonly counts: ReadonlyArray<readonly [number, number]>;
      readonly from: typeof FindMatch.Type;
    }
  | { readonly _tag: "missing"; readonly row: number };

/**
 * Paints the query's matches over the mounted rows with CSS Highlights, follows their DOM
 * mutations, and scrolls the active match into view each time `revealId` changes.
 */
const FindRenderedMarkdown = Mount.makeStream(
  "FindRenderedMarkdown",
  {
    args: {
      /** Empty while find is closed. */
      query: Schema.String,
      active: Schema.NullOr(FindMatch),
      revealId: Schema.Number,
      /** Every row is counted: a reveal with no match by then is dropped. */
      complete: Schema.Boolean,
    },
  },
  (surface: HTMLElement, initial, changes) =>
    Stream.callback<Measured>((queue) =>
      Effect.gen(function* () {
        const highlights = fileFindHighlights(surface.ownerDocument);
        let args = initial;
        const rows = new Map<HTMLElement, RowMatches>();
        const reported = new Map<number, number>();
        let active: {
          readonly row: HTMLElement;
          readonly index: number;
          readonly range: Range;
          readonly text: ReadonlyArray<Range>;
          readonly math: ReadonlyArray<HTMLElement>;
        } | null = null;
        let revealed = args.revealId;
        let requestedRow: number | null = null;
        let frame: number | null = null;
        let observer: MutationObserver | null = null;
        const rowIndex = (row: HTMLElement) => Number(row.dataset["markdownFindRow"]);
        const clearActive = () => {
          if (!active) return;
          for (const part of active.text) highlights?.active.delete(part);
          const rowMath = rows.get(active.row)?.paintedMath;
          for (const element of active.math) {
            if (rowMath?.has(element)) element.dataset["fileFindMatch"] = "match";
            else delete element.dataset["fileFindMatch"];
          }
          active = null;
        };
        const drop = (row: HTMLElement) => {
          const existing = rows.get(row);
          if (active?.row === row) clearActive();
          for (const range of existing?.painted ?? []) highlights?.all.delete(range);
          for (const element of existing?.paintedMath ?? [])
            delete element.dataset["fileFindMatch"];
          rows.delete(row);
        };
        const dropAll = () => {
          for (const row of rows.keys()) drop(row);
          reported.clear();
        };
        const sync = () => {
          const match = args.active;
          const row = match
            ? surface.querySelector<HTMLElement>(`[data-markdown-find-row="${match.row}"]`)
            : null;
          const matches = row ? rows.get(row) : undefined;
          const index = Math.min(match?.occurrence ?? 0, (matches?.offsets.length ?? 0) - 1);
          if (!row || !matches || index < 0) clearActive();
          else if (active?.row !== row || active.index !== index) {
            clearActive();
            const range = matchRange(matches, index);
            if (range) {
              const parts = splitMathRange(range);
              active = { row, index, range, ...parts };
              for (const part of parts.text) highlights?.active.add(part);
              for (const element of parts.math) element.dataset["fileFindMatch"] = "active";
            }
          }
          if (revealed === args.revealId) return;
          // Later counts, such as for links that resolve once the host's settings load, find
          // matches the reader never asked to be taken to.
          if (!match) {
            if (args.complete) revealed = args.revealId;
            return;
          }
          if (match && !row) {
            if (requestedRow !== match.row) {
              requestedRow = match.row;
              Queue.offerUnsafe(queue, { _tag: "missing", row: match.row });
            }
            return;
          }
          requestedRow = null;
          if (!active) return;
          // Opening a fold changes the DOM, and the repaint after it comes back here.
          if (revealFolded(active.range, surface)) return;
          revealed = args.revealId;
          scrollRangeIntoView(active.range, surface);
        };
        // Where the first match in view is, as a browser's find picks: the first row in view, past
        // its matches above the top. Not the match itself: counts read later for rows that change,
        // such as links that resolve once the host's settings load, still start at the view.
        const firstInView = (): typeof FindMatch.Type => {
          const top = surface.getBoundingClientRect().top;
          let last = -1;
          for (const row of [...rows.keys()].sort((a, b) => rowIndex(a) - rowIndex(b))) {
            last = rowIndex(row);
            if (row.getBoundingClientRect().bottom <= top) continue;
            return { row: last, occurrence: firstMatchBelow(row, rows.get(row)!, top) };
          }
          return { row: last + 1, occurrence: 0 };
        };
        const repaint = () => {
          frame = null;
          const query = args.query;
          if (query.length === 0) return;
          const mounted = new Set(surface.querySelectorAll<HTMLElement>(ROW_SELECTOR));
          for (const row of rows.keys()) if (!mounted.has(row)) drop(row);
          const counts: Array<readonly [number, number]> = [];
          for (const row of mounted) {
            let matches = rows.get(row);
            if (!matches) {
              matches = indexRowMatches(row, query);
              rows.set(row, matches);
              for (const range of matches.painted) highlights?.all.add(range);
              for (const element of matches.paintedMath) element.dataset["fileFindMatch"] = "match";
            }
            const count = matches.offsets.length;
            const index = rowIndex(row);
            if (reported.get(index) === count) continue;
            reported.set(index, count);
            counts.push([index, count]);
          }
          if (counts.length > 0) {
            Queue.offerUnsafe(queue, { _tag: "measured", query, counts, from: firstInView() });
          }
          sync();
        };
        const schedule = () => {
          if (frame === null) frame = requestAnimationFrame(repaint);
        };
        const watch = (searching: boolean) => {
          if (searching === (observer !== null)) return;
          if (!searching) {
            observer?.disconnect();
            observer = null;
            return;
          }
          observer = new MutationObserver((records) => {
            let changed = false;
            for (const record of records) {
              const target =
                record.target instanceof Element ? record.target : record.target.parentElement;
              const row = target?.closest<HTMLElement>(ROW_SELECTOR);
              if (row) drop(row);
              // Outside a row, only rows that mount or unmount matter.
              if (row || record.type === "childList") changed = true;
            }
            if (changed) schedule();
          });
          observer.observe(surface, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["hidden", "data-wrap"],
          });
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            watch(args.query.length > 0);
            repaint();
          }),
          () =>
            Effect.sync(() => {
              watch(false);
              if (frame !== null) cancelAnimationFrame(frame);
              dropAll();
            }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const queryChanged = next.query !== args.query;
            args = next;
            watch(next.query.length > 0);
            if (!queryChanged) return sync();
            dropAll();
            if (frame !== null) cancelAnimationFrame(frame);
            repaint();
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

/** Where focus was when find opened, given back when it closes, as apps/web's. */
const RestoreFocus = Mount.make(
  "RestoreFindFocus",
  { args: { open: Schema.Boolean } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      let open = initial.open;
      let previous: HTMLElement | null = null;
      const onFocusIn = (event: FocusEvent) => {
        const bar = node.querySelector("[data-markdown-find-bar]");
        const from = event.relatedTarget;
        if (
          bar !== null &&
          event.target instanceof Node &&
          bar.contains(event.target) &&
          from instanceof HTMLElement &&
          !bar.contains(from)
        ) {
          previous = from;
        }
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => node.addEventListener("focusin", onFocusIn)),
        () => Effect.sync(() => node.removeEventListener("focusin", onFocusIn)),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          const closed = open && !next.open;
          open = next.open;
          if (!closed) return;
          const target = previous?.isConnected
            ? previous
            : node.querySelector<HTMLElement>(`${ROW_SELECTOR} [tabindex]`);
          previous = null;
          target?.focus({ preventScroll: true });
        }),
      );
      return Component.noop;
    }),
);

const FindInput = Html.ref("RenderedMarkdownFindInput", "input");

const RenderedMarkdownFindMessage = UiSchema.TaggedEnum({
  ReceivedFindRequest: { seq: Schema.Number },
  /** The find shortcut, pressed inside the open find, where the preview never hears it. */
  PressedFindShortcut: {},
  ChangedQuery: { value: Schema.String },
  PressedNext: {},
  PressedPrevious: {},
  PressedClose: {},
  /** The rows' text changed, so their counts are read again. */
  ChangedRows: { key: Schema.String },
  MeasuredRows: {
    query: Schema.String,
    counts: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
    from: FindMatch,
  },
  CountedRows: { query: Schema.String, counts: Schema.Array(Schema.Number) },
  MissedRow: { row: Schema.Number },
});

export const RenderedMarkdownFindEvents = UiSchema.TaggedEnum({
  /** The active match is in a row outside the DOM: scroll the row into view, as apps/web's showRow. */
  RequestedRow: { row: Schema.Number },
});

const SearchModel = Schema.Struct({
  indexed: Schema.NullOr(Schema.Array(Schema.Number)),
  measured: Schema.ReadonlyMap(Schema.Number, Schema.Number),
  active: Schema.NullOr(FindMatch),
  revealId: Schema.Number,
});

const totalOf = (search: FindSearch, rowCount: number) => {
  let total = 0;
  for (let row = 0; row < rowCount; row++) total += findCountAt(search, row);
  return total;
};

/** Counts still to come: rows outside the DOM are counted, or else the mounted rows measured. */
const countingOf = (search: FindSearch, indexes: boolean) =>
  indexes ? search.indexed === null : search.measured.size === 0;

/** Steps wait for the rows' counts, as apps/web's. */
const step = (search: FindSearch, direction: 1 | -1, rows: FindRows | undefined): FindSearch => {
  const rowCount = rows?.count ?? 1;
  return countingOf(search, rows !== undefined) || totalOf(search, rowCount) === 0
    ? search
    : {
        ...search,
        active: stepFindMatch(search, direction, rowCount),
        revealId: search.revealId + 1,
      };
};

/**
 * apps/web's RenderedMarkdownFind around a rendered Markdown file: the preview's Cmd/Ctrl+F
 * (`request`, bumped by the preview) opens a find bar above the text that counts, paints and steps
 * through its matches. Key it by file: a new file ends the search.
 */
export const RenderedMarkdownFind = Html.component({
  name: "RenderedMarkdownFind",
  props: Schema.Struct({
    /** Bumped by each find shortcut the preview takes; the bar opens, or takes focus again. */
    request: Schema.Number,
    /** The file is still downloading: the count says Searching… and nothing is painted yet. */
    loading: Schema.optional(Schema.Boolean),
    /** Rows that can be outside the DOM; without it the content is one row, always mounted. */
    rows: Schema.optional(FindRowsSchema),
    /** The keymap that names the preview's find shortcut; the defaults without it. */
    keybindings: Schema.optional(ResolvedKeybindingsConfig),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    /** The request this find last answered, so a remount does not open it again. */
    handled: Schema.Number,
    search: SearchModel,
    /** The rows' key the counts were read for. */
    rowsKey: Schema.NullOr(Schema.String),
    /** The first match in view when the mounted rows were last measured. */
    from: FindMatch,
  }),
  message: RenderedMarkdownFindMessage,
  events: RenderedMarkdownFindEvents,
  reads: { i18n: I18n },
  slots: ["content"],
}).make({
  init: ($) => ({
    open: false,
    query: "",
    handled: $.props.request,
    search: EMPTY_FIND_SEARCH,
    rowsKey: $.props.rows?.key ?? null,
    from: { row: 0, occurrence: 0 },
  }),
  update: {
    ReceivedFindRequest: ($, { seq }) =>
      seq === $.model.handled
        ? $.model
        : $.evolve({ open: true, handled: seq }).run(
            HtmlCommand.focus(FindInput, () => Component.noop),
            HtmlCommand.select(FindInput, () => Component.noop),
          ),
    // apps/web's focusId: each press takes focus and selects the query again.
    PressedFindShortcut: ($) =>
      $.model.open
        ? $.run(
            HtmlCommand.focus(FindInput, () => Component.noop),
            HtmlCommand.select(FindInput, () => Component.noop),
          )
        : $.model,
    ChangedQuery: ($, { value }) =>
      $.evolve({
        query: value,
        search: { ...EMPTY_FIND_SEARCH, revealId: $.model.search.revealId + 1 },
      }),
    PressedNext: ($) => $.evolve({ search: (search) => step(search, 1, $.props.rows) }),
    PressedPrevious: ($) => $.evolve({ search: (search) => step(search, -1, $.props.rows) }),
    PressedClose: ($) => $.evolve({ open: false, query: "", search: EMPTY_FIND_SEARCH }),
    // apps/web's content change: count again but keep the reader's place. Counts read from rows
    // drawn before would otherwise pick the first match when the new count lands first.
    ChangedRows: ($, { key }) =>
      key === $.model.rowsKey
        ? $.model
        : $.evolve({
            rowsKey: key,
            search: (search) => ({ ...search, indexed: null, measured: new Map() }),
          }),
    MeasuredRows: ($, { query, counts, from }) =>
      query !== $.model.query || !$.model.open
        ? $.model
        : $.evolve({
            from,
            search: (search) =>
              withActiveFindMatch(
                { ...search, measured: new Map([...search.measured, ...counts]) },
                from,
                $.props.rows?.count ?? 1,
                $.props.rows === undefined || search.indexed !== null,
              ),
          }),
    CountedRows: ($, { query, counts }) =>
      query !== $.model.query || !$.model.open
        ? $.model
        : $.evolve({
            search: (search) =>
              withActiveFindMatch(
                { ...search, indexed: counts },
                $.model.from,
                $.props.rows?.count ?? 1,
                true,
              ),
          }),
    MissedRow: ($, { row }) => $.emit(RenderedMarkdownFindEvents.RequestedRow({ row })),
  },
  subscriptions: ({ props, model }) => {
    const rows = props.rows;
    const searching = model.open && model.query.trim().length > 0 && props.loading !== true;
    return [
      Subscription.make("find-request", props.request, (seq) =>
        Stream.make(RenderedMarkdownFindMessage.ReceivedFindRequest({ seq })),
      ),
      rows !== undefined &&
        Subscription.make("rows-key", rows.key, (key) =>
          Stream.make(RenderedMarkdownFindMessage.ChangedRows({ key })),
        ),
      rows !== undefined &&
        searching &&
        Subscription.make("count-rows", [model.query, rows.count, rows.key], ([query]) =>
          Stream.fromEffect(
            Effect.map(countRows(rows, query), (counts) =>
              RenderedMarkdownFindMessage.CountedRows({ query, counts }),
            ),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const loading = h.props.loading === true;
    // A query of only spaces would paint every space.
    const hasQuery = model.query.trim().length > 0;
    const searching = model.open && hasQuery && !loading;
    const { search } = model;
    const rowCount = h.props.rows?.count ?? 1;
    const indexes = h.props.rows !== undefined;
    // Rows report their counts a frame after the query changes.
    const counting = loading || (searching && countingOf(search, indexes));
    const total = searching ? totalOf(search, rowCount) : 0;
    const activeRow = searching ? (search.active?.row ?? 0) : 0;
    let activeIndex = search.active?.occurrence ?? 0;
    for (let row = 0; row < activeRow; row++) activeIndex += findCountAt(search, row);
    const cannotStep = counting || total === 0;
    const label = m(msg("Find in file"));
    const keybindings = h.props.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS;
    const findKey = (press: Html.KeyPayload) =>
      resolveShortcutCommand(press, { keybindings, context: { previewFocus: true } }) ===
      "preview.find"
        ? RenderedMarkdownFindMessage.PressedFindShortcut()
        : undefined;
    const bar = h.div
      .attr("data-markdown-find-bar", "")
      // apps/web's findBarStepFromKey: Mod+(Shift+)G steps from anywhere in the bar.
      .on(
        "keydown",
        (press) => {
          if (press.composing) return undefined;
          const step = findStepFromShortcut(press);
          return step === null
            ? undefined
            : step === 1
              ? RenderedMarkdownFindMessage.PressedNext()
              : RenderedMarkdownFindMessage.PressedPrevious();
        },
        { preventDefault: true },
      )
      // In the layout, not over it: a narrow panel's bar would cover matches in the first lines.
      .class("flex shrink-0 justify-end px-3 pt-2")
      .children(
        InputGroup.Root(h, { size: "lg", variant: "popover" })
          .attr("role", "search")
          .attr("aria-label", label)
          .class("w-full max-w-80")
          .children(
            h.input
              .attr("type", "text")
              .attr("role", "searchbox")
              .attr("data-slot", "input-group-control")
              .attr("aria-label", label)
              .attr("placeholder", label)
              .attr("maxlength", "200")
              .attr("spellcheck", "false")
              .attr("autocomplete", "off")
              .ref(FindInput)
              .class(InputGroup.CONTROL, "text-sm")
              .value(model.query)
              .on("input", ({ value }) => RenderedMarkdownFindMessage.ChangedQuery({ value }))
              .on(
                "keydown",
                (press) => {
                  const { key, shift, composing } = press;
                  if (composing) return undefined;
                  if (key === "Escape") return RenderedMarkdownFindMessage.PressedClose();
                  const step = findStepFromShortcut(press);
                  if (step !== null) {
                    return step === 1
                      ? RenderedMarkdownFindMessage.PressedNext()
                      : RenderedMarkdownFindMessage.PressedPrevious();
                  }
                  if (key !== "Enter") return findKey(press);
                  return shift
                    ? RenderedMarkdownFindMessage.PressedPrevious()
                    : RenderedMarkdownFindMessage.PressedNext();
                },
                { preventDefault: true },
              ),
            InputGroup.Addon(h, { align: "end" }).children(
              hasQuery
                ? h.span
                    .attr("role", "status")
                    .class(
                      "min-w-10 text-center text-xs tabular-nums",
                      cannotStep && !counting ? "text-destructive" : "text-muted-foreground",
                    )
                    .children(
                      counting
                        ? loading || indexes
                          ? m(msg("Searching…"))
                          : ""
                        : total <= 0
                          ? "0/0"
                          : `${Math.min(activeIndex, total - 1) + 1}/${total}`,
                    )
                : null,
              Button(h, {
                variant: "ghost",
                size: "icon-xs",
                disabled: cannotStep,
                onPress: RenderedMarkdownFindMessage.PressedPrevious(),
              })
                .attr("aria-label", m(msg("Previous match")))
                .children(LucideIcon(h, ChevronUp)),
              Button(h, {
                variant: "ghost",
                size: "icon-xs",
                disabled: cannotStep,
                onPress: RenderedMarkdownFindMessage.PressedNext(),
              })
                .attr("aria-label", m(msg("Next match")))
                .children(LucideIcon(h, ChevronDown)),
              Button(h, {
                variant: "ghost",
                size: "icon-xs",
                onPress: RenderedMarkdownFindMessage.PressedClose(),
              })
                .attr("aria-label", m(msg("Close find")))
                .children(LucideIcon(h, X)),
            ),
          ),
      );
    const root = h.div
      .class("flex min-h-0 min-w-0 flex-1 flex-col")
      .onMount(RestoreFocus({ open: model.open }));
    // The innermost keydown handler takes every key, so a closed find leaves the preview's find
    // shortcut to the preview, and an open one answers it itself.
    return (
      model.open
        ? root.on(
            "keydown",
            (press) =>
              press.composing
                ? undefined
                : press.key === "Escape"
                  ? RenderedMarkdownFindMessage.PressedClose()
                  : findKey(press),
            { preventDefault: true },
          )
        : root
    ).children(
      model.open ? bar : null,
      h.div
        .class("flex min-h-0 min-w-0 flex-1 flex-col")
        // Turns on the file find highlight styles under this surface only; see index.css.
        .attr("data-file-find-highlights", searching ? "" : undefined)
        .onMount(
          FindRenderedMarkdown({
            query: searching ? model.query : "",
            active: search.active,
            revealId: search.revealId,
            complete: !counting,
          }).pipe(
            Mount.map((measured) =>
              measured._tag === "missing"
                ? RenderedMarkdownFindMessage.MissedRow({ row: measured.row })
                : RenderedMarkdownFindMessage.MeasuredRows({
                    query: measured.query,
                    counts: [...measured.counts],
                    from: measured.from,
                  }),
            ),
          ),
        )
        .children(
          indexes
            ? h.slots.content
            : h.div
                .attr("data-markdown-find-row", "0")
                .class("flex min-h-0 min-w-0 flex-1 flex-col")
                .children(h.slots.content),
        ),
    );
  },
});
