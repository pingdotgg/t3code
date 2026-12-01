import { Component, Mount } from "@effect/ui";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

const BOTTOM_THRESHOLD_PX = 80;

/**
 * Keeps the timeline pinned to the bottom while the user is there (content growth included,
 * through a ResizeObserver) and reports whether it is at the bottom. Jumps go through the
 * timeline's virtual list.
 */
export const FollowTimeline = Mount.makeStream(
  "FollowTimeline",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<boolean>((queue) =>
      Effect.gen(function* () {
        let stick = true;
        let last: boolean | null = null;
        const distance = () => node.scrollHeight - node.scrollTop - node.clientHeight;
        const report = () => {
          const atBottom = distance() < BOTTOM_THRESHOLD_PX;
          stick = atBottom;
          if (atBottom !== last) {
            last = atBottom;
            Queue.offerUnsafe(queue, atBottom);
          }
        };
        const follow = () => {
          if (stick) node.scrollTop = node.scrollHeight;
        };
        // Opening a fold or a tool call grows the content under the pointer; as apps/web keeps a
        // disclosure in place, that growth must not pull the view to the end.
        const holdForDisclosure = (event: Event) => {
          if (!(event.target instanceof Element) || !event.target.closest("[aria-expanded]"))
            return;
          stick = false;
          requestAnimationFrame(() => requestAnimationFrame(report));
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            node.addEventListener("scroll", report, { passive: true });
            node.addEventListener("click", holdForDisclosure, { capture: true });
            const observer =
              typeof ResizeObserver === "undefined" ? null : new ResizeObserver(follow);
            const content = node.firstElementChild;
            if (observer && content) observer.observe(content);
            node.scrollTop = node.scrollHeight;
            report();
            return observer;
          }),
          (observer) =>
            Effect.sync(() => {
              node.removeEventListener("scroll", report);
              node.removeEventListener("click", holdForDisclosure, { capture: true });
              observer?.disconnect();
            }),
        );
      }),
    ),
);

const FIND_HIGHLIGHT = "t3-thread-find";
const FIND_ACTIVE_HIGHLIGHT = "t3-thread-find-active";
const FIND_MATCH_VIEW_MARGIN = 96;

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function highlightApi(): {
  readonly registry: HighlightRegistry;
  readonly make: (ranges: ReadonlyArray<Range>) => unknown;
} | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Array<Range>) => unknown })
    .Highlight;
  if (!css?.highlights || !HighlightCtor) return null;
  return { registry: css.highlights, make: (ranges) => new HighlightCtor(...ranges) };
}

/**
 * The query's ranges in one row's searchable text, as apps/web collectThreadFindRanges: text
 * runs join across inline elements and break at blocks, so a match may span formatting.
 */
function rowRanges(row: Element, query: string): Array<Range> {
  const ranges: Array<Range> = [];
  for (const scope of row.querySelectorAll("[data-thread-find-text]")) {
    if (scope.parentElement?.closest("[data-thread-find-text]")) continue;
    let text = "";
    let nodes: Array<{ node: Node; start: number; end: number }> = [];
    const flush = () => {
      let first = 0;
      let last = 0;
      for (const offset of findThreadSearchOccurrences(text, query)) {
        while (first < nodes.length && nodes[first]!.end <= offset) first++;
        if (last < first) last = first;
        while (last < nodes.length && nodes[last]!.end < offset + query.length) last++;
        const start = nodes[first];
        const end = nodes[last];
        if (!start || !end) continue;
        const range = document.createRange();
        range.setStart(start.node, offset - start.start);
        range.setEnd(end.node, offset + query.length - end.start);
        ranges.push(range);
      }
      text = "";
      nodes = [];
    };
    const visit = (node: Node, inPre: boolean) => {
      const element = node.nodeType === 1 ? (node as Element) : null;
      if (element?.matches("svg")) return;
      if (element?.matches('[data-thread-find-ignore], [role="toolbar"]')) {
        flush();
        return;
      }
      const tag = element?.tagName.toLowerCase() ?? "";
      const block = THREAD_FIND_BLOCK_TAGS.has(tag);
      if (block) flush();
      if (node.nodeType === 3) {
        const value = node.nodeValue ?? "";
        const start = text.length;
        text += inPre ? value : value.replace(/\r?\n/g, " ");
        nodes.push({ node, start, end: text.length });
      }
      for (const child of node.childNodes) visit(child, inPre || tag === "pre");
      if (block) flush();
    };
    visit(scope, false);
    flush();
  }
  return ranges;
}

/**
 * Paints find matches in the rows the timeline has rendered with the CSS Custom Highlight API,
 * so markdown is never rewritten, and brings the active one into view once its row renders.
 * Counting happens on the row model; this only sees the DOM.
 */
export const HighlightFindMatches = Mount.make(
  "HighlightFindMatches",
  {
    args: {
      query: Schema.String,
      activeRowId: Schema.NullOr(Schema.String),
      activeOccurrence: Schema.Number,
      /** Changes with each navigation, so stepping back to one match reveals it again. */
      navigation: Schema.String,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const api = highlightApi();
      if (api === null) return Component.noop;
      let args = initial;
      let frame = 0;
      let revealed = "";
      const cache = new Map<Element, ReadonlyArray<Range>>();
      const clear = () => {
        api.registry.delete(FIND_HIGHLIGHT);
        api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
      };
      const reveal = (range: Range) => {
        const viewport = node.closest<HTMLElement>("[data-thread-timeline]");
        const rect = range.getBoundingClientRect();
        if (!viewport || rect.height === 0) return false;
        const box = viewport.getBoundingClientRect();
        const margin = Math.min(
          FIND_MATCH_VIEW_MARGIN,
          Math.max(0, (box.height - rect.height) / 2),
        );
        const delta =
          rect.top < box.top + margin
            ? rect.top - box.top - margin
            : rect.bottom > box.bottom - margin
              ? rect.bottom - box.bottom + margin
              : 0;
        if (Math.abs(delta) >= 1) viewport.scrollTop += delta;
        return true;
      };
      const apply = () => {
        frame = 0;
        const query = args.query.trim();
        if (query.length === 0) {
          cache.clear();
          clear();
          return;
        }
        const ranges: Array<Range> = [];
        let active: Range | null = null;
        const rows = new Set(node.querySelectorAll("[data-timeline-row-id]"));
        for (const row of cache.keys()) if (!rows.has(row)) cache.delete(row);
        for (const row of rows) {
          let found = cache.get(row);
          if (found === undefined || found.some((range) => !row.contains(range.startContainer))) {
            found = rowRanges(row, query);
            cache.set(row, found);
          }
          ranges.push(...found);
          if (row.getAttribute("data-timeline-row-id") === args.activeRowId && found.length > 0) {
            active = found[Math.min(args.activeOccurrence, found.length - 1)]!;
          }
        }
        if (ranges.length === 0) {
          clear();
          return;
        }
        api.registry.set(FIND_HIGHLIGHT, api.make(ranges));
        if (active === null) api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
        else api.registry.set(FIND_ACTIVE_HIGHLIGHT, api.make([active]));
        // The list's own jump to the row lands first; the match is placed a frame later.
        if (active !== null && revealed !== args.navigation) {
          const target = active;
          const navigation = args.navigation;
          requestAnimationFrame(() => {
            if (
              args.navigation === navigation &&
              target.startContainer.isConnected &&
              reveal(target)
            )
              revealed = navigation;
          });
        }
      };
      const schedule = () => {
        if (frame === 0 && args.query.trim().length > 0) frame = requestAnimationFrame(apply);
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const observer = new MutationObserver((records) => {
            for (const record of records) {
              const target =
                record.target.nodeType === 1
                  ? (record.target as Element)
                  : record.target.parentElement;
              const row = target?.closest("[data-timeline-row-id]");
              if (row) cache.delete(row);
            }
            schedule();
          });
          observer.observe(node, { subtree: true, childList: true, characterData: true });
          apply();
          return observer;
        }),
        (observer) =>
          Effect.sync(() => {
            observer.disconnect();
            if (frame !== 0) cancelAnimationFrame(frame);
            clear();
          }),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          if (next.query !== args.query) cache.clear();
          args = next;
          if (frame !== 0) cancelAnimationFrame(frame);
          frame = requestAnimationFrame(apply);
        }),
      );
      return Component.noop;
    }),
);

/** Focuses a field the moment it appears, such as the find input. */
export const FocusOnMount = Mount.make(
  "FocusOnMount",
  { args: { field: Schema.String } },
  (node: HTMLElement) =>
    Effect.sync(() => {
      node.focus();
      return Component.noop;
    }),
);

/**
 * Hands focus back to the composer's prompt each time `nonce` moves, as apps/web does when the
 * find bar closes. The prompt belongs to the Composer, so this reaches it through the wrapper.
 */
export const FocusPromptOnRequest = Mount.make(
  "FocusPromptOnRequest",
  { args: { nonce: Schema.Number } },
  (node: HTMLElement, _initial, changes) =>
    Stream.runForEach(changes, () =>
      Effect.sync(() => node.querySelector<HTMLTextAreaElement>("textarea")?.focus()),
    ).pipe(Effect.as(Component.noop)),
);

/**
 * apps/web AssistantSelectionToolbar: text selected in an assistant response gets a floating
 * "Cite" button; pressing it hands the text on. Mounted on any element inside the timeline.
 */
export const CiteSelection = Mount.makeStream(
  "CiteSelection",
  { args: { label: Schema.String, tooLongLabel: Schema.String, maxLength: Schema.Number } },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<string>((queue) =>
      Effect.gen(function* () {
        let args = initial;
        let pending = 0;
        let text = "";
        const button = document.createElement("button");
        button.type = "button";
        button.className =
          "fixed z-50 hidden h-7 items-center gap-1 rounded-md border border-border bg-popover px-2 text-xs font-medium text-popover-foreground shadow-md hover:bg-accent disabled:opacity-60";
        button.setAttribute("data-cite-selection", "");
        // Keeps the selection: a mousedown on the button would collapse it before the click.
        const keepSelection = (event: Event) => event.preventDefault();
        const hide = () => {
          button.classList.add("hidden");
          button.classList.remove("inline-flex");
          text = "";
        };
        const place = () => {
          pending = 0;
          const scope = node.closest("[data-thread-timeline]");
          const selection = window.getSelection();
          if (scope === null || selection === null || selection.isCollapsed) return hide();
          const range = selection.getRangeAt(0);
          const start =
            range.startContainer instanceof Element
              ? range.startContainer
              : range.startContainer.parentElement;
          const end =
            range.endContainer instanceof Element
              ? range.endContainer
              : range.endContainer.parentElement;
          const row = start?.closest('[data-timeline-row="assistant"]');
          if (
            !row ||
            !scope.contains(row) ||
            end?.closest('[data-timeline-row="assistant"]') !== row
          ) {
            return hide();
          }
          const selected = selection.toString().trim();
          if (selected.length === 0) return hide();
          text = selected;
          const tooLong = selected.length > args.maxLength;
          button.textContent = args.label;
          button.disabled = tooLong;
          button.setAttribute("aria-label", tooLong ? args.tooLongLabel : args.label);
          const rect = range.getBoundingClientRect();
          button.style.left = `${Math.max(8, Math.min(rect.right, window.innerWidth - 80))}px`;
          button.style.top = `${Math.max(8, rect.bottom + 6)}px`;
          button.classList.remove("hidden");
          button.classList.add("inline-flex");
        };
        const schedule = () => {
          if (pending === 0) pending = requestAnimationFrame(place);
        };
        const cite = () => {
          if (text.length === 0 || text.length > args.maxLength) return;
          Queue.offerUnsafe(queue, text);
          window.getSelection()?.removeAllRanges();
          hide();
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            document.body.append(button);
            button.addEventListener("mousedown", keepSelection);
            button.addEventListener("click", cite);
            document.addEventListener("selectionchange", schedule);
            node
              .closest("[data-thread-timeline]")
              ?.addEventListener("scroll", hide, { passive: true });
          }),
          () =>
            Effect.sync(() => {
              if (pending !== 0) cancelAnimationFrame(pending);
              document.removeEventListener("selectionchange", schedule);
              node.closest("[data-thread-timeline]")?.removeEventListener("scroll", hide);
              button.remove();
            }),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            args = next;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

/** apps/web forwardWheelToTimeline: a wheel over the minimap scrolls the timeline beside it. */
export const ForwardMinimapWheel = Mount.make(
  "ForwardMinimapWheel",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onWheel = (event: WheelEvent) => {
          if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0) return;
          const timeline = node.parentElement?.querySelector<HTMLElement>("[data-thread-timeline]");
          if (!timeline) return;
          event.preventDefault();
          const unit =
            event.deltaMode === WheelEvent.DOM_DELTA_LINE
              ? 16
              : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                ? timeline.clientHeight
                : 1;
          timeline.scrollBy({ top: event.deltaY * unit });
        };
        node.addEventListener("wheel", onWheel, { passive: false });
        return onWheel;
      }),
      (onWheel) => Effect.sync(() => node.removeEventListener("wheel", onWheel)),
    ).pipe(Effect.as(Component.noop)),
);
