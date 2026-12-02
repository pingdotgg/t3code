import { Component, Mount } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
  EnvironmentId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { createElement, Quote } from "lucide";
import { findThreadSearchOccurrences } from "@t3tools/shared/threadSearch";

import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "../../lib/assistantTextSelection.ts";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "../../lib/selectionActions.ts";
import { buttonClass } from "../../ui/Button.ts";
import { mergeClasses } from "../../ui/internal.ts";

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
            // Hidden helpers, such as the Cite toolbar's, sit beside the content.
            const content = [...node.children].find((child) => !child.hasAttribute("hidden"));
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
 * apps/web AssistantSelectionToolbar: text selected in a response gets a floating "Cite" button;
 * pressing it hands on the citation. Mounted on a hidden child of the timeline's scroller.
 */
export const CiteSelection = Mount.makeStream(
  "CiteSelection",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      label: Schema.String,
      ariaLabel: Schema.String,
      tooLongLabel: Schema.String,
      tooLongAriaLabel: Schema.String,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<AssistantCitation>((queue) =>
      Effect.gen(function* () {
        const viewport = node.parentElement;
        if (viewport === null) return;
        let args = initial;
        let citation: AssistantCitation | null = null;
        const button = document.createElement("button");
        button.type = "button";
        button.className = mergeClasses(
          buttonClass({ size: "xs", variant: "glass" }),
          "fixed z-50 max-w-[calc(100vw-1rem)]",
        );
        button.dataset.slot = "button";
        button.dataset.citeSelection = "";
        const icon = createElement(Quote, { "aria-hidden": "true", class: "size-3.5" });
        const label = document.createElement("span");
        button.append(icon, label);
        const clear = () => {
          citation = null;
          button.remove();
        };
        const show = (next: AssistantCitation, position: SelectionActionPoint) => {
          citation = next;
          const tooLong = next.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
          button.disabled = tooLong;
          button.setAttribute("aria-label", tooLong ? args.tooLongAriaLabel : args.ariaLabel);
          label.textContent = tooLong ? args.tooLongLabel : args.label;
          if (!button.isConnected) document.body.append(button);
          // Clamped inside the window once measured, as apps/web's layout effect.
          const rect = button.getBoundingClientRect();
          button.style.left = `${Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8))}px`;
          button.style.top = `${Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8))}px`;
        };
        const update = (pointer: SelectionActionPoint | null) => {
          const captured = captureAssistantTextSelection(viewport, window.getSelection());
          const messageId = captured?.source.dataset.assistantCitationSource;
          if (!captured || !messageId) return clear();
          const rect = captured.range.getBoundingClientRect();
          const viewportRect = viewport.getBoundingClientRect();
          if (!isSelectionRectVisible(rect, [viewportRect]) || !selectionVisible(captured.range)) {
            return clear();
          }
          const rects = captured.range.getClientRects();
          const pointerOnText =
            pointer !== null &&
            Array.from(rects).some(
              (line) =>
                pointer.x >= line.left - 8 &&
                pointer.x <= line.right + 8 &&
                pointer.y >= line.top - 8 &&
                pointer.y <= line.bottom + 8,
            );
          show(
            {
              version: 1,
              environmentId: args.environmentId,
              threadId: args.threadId,
              messageId: MessageId.make(messageId),
              ...captured.selector,
            },
            resolveSelectionActionPosition({
              bounds: viewportRect,
              selectionRect: rects.item(rects.length - 1) ?? rect,
              pointer: pointerOnText ? pointer : null,
              viewport: { width: window.innerWidth, height: window.innerHeight },
            }),
          );
        };
        // A selection can cross blocks with different clipping ancestors.
        const selectionVisible = (range: Range) => {
          const viewportRect = viewport.getBoundingClientRect();
          const common = range.commonAncestorContainer;
          const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
          for (
            let text = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
            text;
            text = walker.nextNode()
          ) {
            if (!range.intersectsNode(text)) continue;
            if (text.parentElement && getComputedStyle(text.parentElement).userSelect === "none")
              continue;
            const fragment = document.createRange();
            fragment.selectNodeContents(text);
            if (text === range.startContainer) fragment.setStart(text, range.startOffset);
            if (text === range.endContainer) fragment.setEnd(text, range.endOffset);
            if (!fragment.toString().trim()) continue;
            const lines = Array.from(fragment.getClientRects());
            if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
            const clips: Array<Pick<DOMRect, "left" | "right" | "top" | "bottom">> = [viewportRect];
            for (
              let element = text.parentElement;
              element && element !== viewport;
              element = element.parentElement
            ) {
              const style = getComputedStyle(element);
              const clipX = style.overflowX !== "visible";
              const clipY = style.overflowY !== "visible";
              if (!clipX && !clipY) continue;
              const bounds = element.getBoundingClientRect();
              const left = bounds.left + element.clientLeft;
              const top = bounds.top + element.clientTop;
              clips.push({
                left: clipX ? left : -Infinity,
                right: clipX ? left + element.clientWidth : Infinity,
                top: clipY ? top : -Infinity,
                bottom: clipY ? top + element.clientHeight : Infinity,
              });
            }
            if (lines.some((line) => isSelectionRectVisible(line, clips))) return true;
          }
          return false;
        };
        const actions = observeSelectionActions({
          element: viewport,
          getActionElement: () => (button.isConnected ? button : null),
          restoreAfterScroll: true,
          immediateMultiClick: true,
          onSelection: update,
          onDismiss: clear,
        });
        const dismiss = () => {
          actions.cancel();
          clear();
        };
        const cite = () => {
          if (citation === null || citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH)
            return;
          Queue.offerUnsafe(queue, citation);
          window.getSelection()?.removeAllRanges();
          dismiss();
        };
        // Keeps the selection: a pointerdown on the button would collapse it before the click.
        const keepSelection = (event: Event) => event.preventDefault();
        const onButtonKey = (event: KeyboardEvent) => {
          event.stopPropagation();
          if (event.key === "Escape" && !event.isComposing) {
            event.preventDefault();
            dismiss();
          }
        };
        // apps/web: Tab moves to the toolbar from the selection.
        const focusActions = (event: KeyboardEvent) => {
          if (
            event.key !== "Tab" ||
            event.shiftKey ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            event.isComposing ||
            event.defaultPrevented ||
            !button.isConnected ||
            button.disabled ||
            button.contains(event.target as Node)
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          button.focus({ preventScroll: true });
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            button.addEventListener("pointerdown", keepSelection);
            button.addEventListener("click", cite);
            button.addEventListener("keydown", onButtonKey);
            document.addEventListener("keydown", focusActions, true);
            document.addEventListener("selectionchange", actions.selectionChanged);
          }),
          () =>
            Effect.sync(() => {
              document.removeEventListener("keydown", focusActions, true);
              document.removeEventListener("selectionchange", actions.selectionChanged);
              actions.dispose();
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

/** The Cite toolbar on a timeline: a hidden child of its scroller that watches its selections. */
export const CiteSelectionToolbar = <M>(
  h: Html.H<M>,
  m: Messages,
  options: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly onCite: (citation: AssistantCitation) => M;
  },
) =>
  h.span.attr("hidden", "").onMount(
    CiteSelection({
      environmentId: options.environmentId,
      threadId: options.threadId,
      label: m(msg({ context: "verb, button that quotes the selected text" })`Cite`),
      ariaLabel: m(msg("Cite selection in composer")),
      tooLongLabel: m(msg("Shorten selection")),
      tooLongAriaLabel: m(msg("Selection is too long to cite")),
    }).pipe(Mount.map(options.onCite)),
  );

const CITATION_HIGHLIGHT = "t3-assistant-citation";
const CITATION_HIGHLIGHT_MS = 3000;

/**
 * apps/web AssistantCitationSource: once the cited response renders, scrolls its quoted passage
 * into view and highlights it for a moment. Each new `nonce` reveals it again. Mounted on a
 * hidden child of the timeline's scroller.
 */
export const RevealCitation = Mount.make(
  "RevealCitation",
  { args: { href: Schema.String, nonce: Schema.Number } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const viewport = node.parentElement;
      const api = highlightApi();
      if (viewport === null) return Component.noop;
      let observer: MutationObserver | null = null;
      let timer = 0;
      const stop = () => {
        observer?.disconnect();
        observer = null;
        window.clearTimeout(timer);
        api?.registry.delete(CITATION_HIGHLIGHT);
      };
      const reveal = (href: string) => {
        const citation = parseAssistantCitationHref(href);
        if (citation === null) return true;
        const source = [
          ...viewport.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
        ].find((element) => element.dataset.assistantCitationSource === citation.messageId);
        if (source === undefined) return false;
        const range = resolveAssistantCitationRange(source, citation);
        const rect = (range ?? source).getBoundingClientRect();
        if (rect.height <= 0) return false;
        const box = viewport.getBoundingClientRect();
        viewport.scrollTop += rect.top - box.top - Math.min(120, viewport.clientHeight / 3);
        if (range !== null && api !== null) {
          api.registry.set(CITATION_HIGHLIGHT, api.make([range]));
          timer = window.setTimeout(
            () => api.registry.delete(CITATION_HIGHLIGHT),
            CITATION_HIGHLIGHT_MS,
          );
        }
        return true;
      };
      // The list renders the cited row after its jump lands, so wait for it to appear.
      const start = (href: string) => {
        stop();
        if (href === "" || reveal(href)) return;
        observer = new MutationObserver(() => {
          if (reveal(href)) {
            observer?.disconnect();
            observer = null;
          }
        });
        observer.observe(viewport, { subtree: true, childList: true, characterData: true });
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => requestAnimationFrame(() => start(initial.href))),
        (frame) =>
          Effect.sync(() => {
            cancelAnimationFrame(frame);
            stop();
          }),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => requestAnimationFrame(() => start(next.href))),
      );
      return Component.noop;
    }),
);

/** apps/web forwardWheelToTimeline: a wheel over the minimap scrolls the timeline beside it. */
export const ForwardMinimapWheel = Mount.make(
  "ForwardMinimapWheel",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onWheel = (event: WheelEvent) => {
          // Shift-wheel scrolls sideways; trackpads can add vertical noise to a horizontal swipe.
          const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
          if (event.defaultPrevented || event.ctrlKey || event.deltaY === 0 || horizontal) return;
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
