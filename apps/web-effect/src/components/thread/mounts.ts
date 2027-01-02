import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import { ReadAloudSettings } from "@t3tools/contracts/readAloud";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  transitionThreadHistoryAutoLoad,
} from "@t3tools/client-runtime/state/threads";
import { MessagesSquare, Quote, Volume2 } from "lucide";
import {
  cardFitsAt,
  cardLaneAnchor,
  waitingCardLane,
  type CanvasLane,
  type LaneTransition,
} from "./chatCanvasLane.ts";
import {
  createPageScrollController,
  getPageScrollEnv,
  getTimelinePageScrollKey,
} from "./pageScroll.ts";

import { findRangesIn, revealFolded, splitMathRange } from "../../lib/findRuns.ts";
import { resolveFindMath } from "../../lib/markdown/findMath.ts";
import { focusedSelection, isElementOfAnyWindow, observeOwnResize } from "../../lib/ownerWindow.ts";
import {
  captureAssistantTextSelection,
  resolveAssistantCitationRange,
} from "../../lib/assistantTextSelection.ts";
import {
  intersectSelectionRects,
  isSelectionRectVisible,
  observeSelectionActions,
  selectionClipRects,
} from "../../lib/selectionActions.ts";
import { PlaceSelectionToolbar, SelectionPlacement } from "../../lib/selectionToolbar.ts";
import { MarkdownServerOrigin, threadLinkOrigins } from "../../lib/markdown/serverOrigin.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, LucideIcon, Toast } from "../../ui/index.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import {
  type KeyPressLike,
  type ShortcutContext,
  appKeybindingsOf,
  awayHome,
  resolveShortcutCommand,
} from "../../lib/keybindings.ts";
import { ShortcutValues, chatShortcutContext } from "../threadShortcutContext.ts";
import { ReadAloud } from "../../services/ReadAloud.ts";
import { readAloudId, readAloudJumpFailed } from "./ReadAloud.ts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { isPressMove } from "../../lib/pressPointer.ts";
import { preserveReadingPosition } from "../../lib/preserveReadingPosition.ts";
import { isEditableTarget } from "../../lib/editableFocus.ts";

const FIND_HIGHLIGHT = "t3-thread-find";
/** On the timeline while it shows find matches; the find `::highlight` rules match only under it. */
const FIND_HIGHLIGHT_MARKER = "data-thread-find-highlights";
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
    resolveFindMath(scope);
    ranges.push(...findRangesIn(scope, query, true));
  }
  return ranges;
}

/** How far to scroll `box` to show a match at `rect` with some margin. */
const revealDelta = (rect: DOMRect, box: DOMRect) => {
  const margin = Math.min(FIND_MATCH_VIEW_MARGIN, Math.max(0, (box.height - rect.height) / 2));
  // A match taller than the space keeps its top in view rather than its bottom.
  return rect.top < box.top + margin
    ? rect.top - box.top - margin
    : rect.bottom > box.bottom - margin
      ? Math.min(rect.bottom - box.bottom + margin, rect.top - box.top - margin)
      : 0;
};

/**
 * Paints find matches in the rows the timeline has rendered with the CSS Custom Highlight API,
 * so markdown is never rewritten, and brings the active one into view once its row renders.
 * Counting happens on the row model; this only sees the DOM.
 */
export const HighlightFindMatches = Mount.make(
  "HighlightFindMatches",
  {
    args: {
      /**
       * The page has one set of find highlights: only the shown thread's mount writes them, and a
       * hidden one leaves them to it.
       */
      active: Schema.Boolean,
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
      let revealFrame = 0;
      let revealed = "";
      const cache = new Map<Element, ReadonlyArray<Range>>();
      // Formulas a match covers carry `data-thread-find-match`, which tints them whole.
      let tinted = new Map<HTMLElement, "match" | "active">();
      const tint = (next: Map<HTMLElement, "match" | "active">) => {
        for (const element of tinted.keys()) {
          if (!next.has(element)) delete element.dataset.threadFindMatch;
        }
        for (const [element, state] of next) {
          if (element.dataset.threadFindMatch !== state) element.dataset.threadFindMatch = state;
        }
        tinted = next;
      };
      const clear = () => {
        api.registry.delete(FIND_HIGHLIGHT);
        api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
        node.removeAttribute(FIND_HIGHLIGHT_MARKER);
        tint(new Map());
      };
      const reveal = (range: Range) => {
        const viewport = node.closest<HTMLElement>("[data-thread-timeline]");
        let rect = range.getBoundingClientRect();
        if (!viewport || rect.height === 0) return false;
        // apps/web: a long message keeps its height limit and scrolls to the match itself.
        const start = range.startContainer;
        const body = (start.nodeType === 1 ? (start as Element) : start.parentElement)?.closest(
          "[data-thread-find-scroll]",
        );
        if (body) {
          body.scrollTop += revealDelta(rect, body.getBoundingClientRect());
          rect = range.getBoundingClientRect();
        }
        const delta = revealDelta(rect, viewport.getBoundingClientRect());
        if (Math.abs(delta) >= 1) viewport.scrollTop += delta;
        return true;
      };
      const apply = () => {
        frame = 0;
        if (!args.active) return;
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
        const textRanges: Array<Range> = [];
        const math = new Map<HTMLElement, "match" | "active">();
        for (const range of ranges) {
          if (range === active) continue;
          const parts = splitMathRange(range);
          textRanges.push(...parts.text);
          for (const element of parts.math) math.set(element, "match");
        }
        const activeParts = active === null ? null : splitMathRange(active);
        for (const element of activeParts?.math ?? []) math.set(element, "active");
        api.registry.set(FIND_HIGHLIGHT, api.make(textRanges));
        node.setAttribute(FIND_HIGHLIGHT_MARKER, "");
        tint(math);
        if (activeParts === null) api.registry.delete(FIND_ACTIVE_HIGHLIGHT);
        else api.registry.set(FIND_ACTIVE_HIGHLIGHT, api.make([...activeParts.text]));
        // The list's own jump to the row lands first; the match is placed a frame later.
        if (active !== null && revealed !== args.navigation) {
          // A fold that hides the match opens for it; its growth re-applies, and then reveals.
          revealFolded(active, node);
          const target = active;
          const navigation = args.navigation;
          cancelAnimationFrame(revealFrame);
          revealFrame = requestAnimationFrame(() => {
            revealFrame = 0;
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
        if (frame === 0 && args.active && args.query.trim().length > 0) {
          frame = requestAnimationFrame(apply);
        }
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
            if (revealFrame !== 0) cancelAnimationFrame(revealFrame);
            if (args.active) clear();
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

/** What the selection watcher reports: a citable selection and where its toolbar goes, or none. */
export const CiteSelectionReport = UiSchema.TaggedEnum({
  Selected: { citation: AssistantCitation, placement: SelectionPlacement },
  Cleared: {},
  /** Tab from the selection moves to the toolbar, as apps/web's does. */
  RequestedFocus: {},
  /** The Cite Selection shortcut (`chat.citeSelection`), which presses Cite. */
  PressedCiteShortcut: {},
});
type CiteSelectionReport = typeof CiteSelectionReport.Type;

/**
 * apps/web's Cite Selection shortcut: whether a press runs `chat.citeSelection` for a selection,
 * with `when` clauses reading the chat's shortcut context.
 * In an editable field it does only while that field's chat still holds the selection, as when a
 * screen reader selects reply text with focus left in the composer.
 */
export const pressesCiteShortcut = (
  press: KeyPressLike,
  keybindings: ResolvedKeybindingsConfig,
  context: ShortcutContext,
  selectionInTimeline: () => boolean,
): boolean => {
  const editableFocus = press.editable === true;
  return (
    resolveShortcutCommand(press, { keybindings, context: { ...context, editableFocus } }) ===
      "chat.citeSelection" &&
    (!editableFocus || selectionInTimeline())
  );
};

/**
 * Watches the selections in the timeline's scroller (the host's parent) and reports each citable
 * one with where its button goes. The button is the host's own child, drawn by the view.
 */
export const WatchCiteSelection = Mount.makeStream(
  "WatchCiteSelection",
  {
    args: {
      environmentId: EnvironmentId,
      threadId: ThreadId,
      keybindings: ResolvedKeybindingsConfig,
      shortcutValues: ShortcutValues,
      sideChat: Schema.NullOr(Schema.String),
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<CiteSelectionReport>((queue) =>
      Effect.gen(function* () {
        const viewport = node.parentElement;
        if (viewport === null) return;
        let args = initial;
        const button = () => node.querySelector<HTMLElement>("[data-cite-selection]");
        const report = (next: CiteSelectionReport) => Queue.offerUnsafe(queue, next);
        // A selection can cross blocks with different clipping ancestors.
        const document = node.ownerDocument;
        const getComputedStyle = (element: Element) =>
          (document.defaultView ?? window).getComputedStyle(element);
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
        const update = (releaseX: number | null, touchClearance: number) => {
          const captured = captureAssistantTextSelection(viewport, document.getSelection());
          const messageId = captured?.source.dataset.assistantCitationSource;
          if (!captured || !messageId) return report(CiteSelectionReport.Cleared());
          const rect = captured.range.getBoundingClientRect();
          const viewportRect = viewport.getBoundingClientRect();
          if (!isSelectionRectVisible(rect, [viewportRect]) || !selectionVisible(captured.range)) {
            return report(CiteSelectionReport.Cleared());
          }
          const view = document.defaultView ?? window;
          const common = captured.range.commonAncestorContainer;
          // Text scrolled out of a code block must not push the toolbar away from the rest.
          const selected = intersectSelectionRects(rect, [
            viewportRect,
            ...selectionClipRects(
              common instanceof Element ? common : common.parentElement,
              viewport,
            ),
          ]);
          report(
            CiteSelectionReport.Selected({
              citation: {
                version: 1,
                environmentId: args.environmentId,
                threadId: args.threadId,
                messageId: MessageId.make(messageId),
                ...captured.selector,
              },
              placement: {
                // The toolbar may cover the composer to stay below text at the end of the timeline.
                bounds: {
                  left: viewportRect.left,
                  top: viewportRect.top,
                  right: viewportRect.right,
                  bottom: view.innerHeight,
                },
                selectionTop: selected.top,
                selectionBottom: selected.bottom,
                // The message's own edge, so selections without a release point share one column.
                anchorLeft: captured.source.getBoundingClientRect().left,
                releaseX,
                touchClearance,
              },
            }),
          );
        };
        const actions = observeSelectionActions({
          element: viewport,
          getActionElement: button,
          restoreAfterScroll: true,
          immediateMultiClick: true,
          // A touch long press on a response's text keeps Cite, clear of the browser's handles.
          canHandleTouchSelection: (target) =>
            isElementOfAnyWindow(target) &&
            !target.closest("a, button, img, [role=button]") &&
            !isEditableTarget(target) &&
            captureAssistantTextSelection(viewport, document.getSelection())?.source.contains(
              target,
            ) === true,
          onSelection: update,
          onDismiss: () => report(CiteSelectionReport.Cleared()),
        });
        // Keeps the selection: a pointerdown on the button would collapse it before the click.
        const keepSelection = (event: Event) => {
          if (event.target instanceof Node && button()?.contains(event.target)) {
            event.preventDefault();
          }
        };
        const focusActions = (event: KeyboardEvent) => {
          const target = button();
          if (event.isComposing || event.defaultPrevented || target === null) return;
          // Cite belongs to whichever visible timeline owns the selection, toolbar focus included.
          if (
            target.querySelector('[data-assistant-cite-action="enabled"]') !== null &&
            pressesCiteShortcut(
              {
                key: event.key,
                code: event.code,
                meta: event.metaKey,
                ctrl: event.ctrlKey,
                shift: event.shiftKey,
                alt: event.altKey,
                altGraph: event.getModifierState("AltGraph"),
                editable: isEditableTarget(event.target),
              },
              args.keybindings,
              chatShortcutContext(args.shortcutValues, args.sideChat, {}),
              () => captureAssistantTextSelection(viewport, document.getSelection()) !== null,
            )
          ) {
            event.preventDefault();
            event.stopPropagation();
            report(CiteSelectionReport.PressedCiteShortcut());
            return;
          }
          if (
            event.key !== "Tab" ||
            event.shiftKey ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            target.querySelector("button:enabled") === null ||
            (event.target instanceof Node && target.contains(event.target))
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          report(CiteSelectionReport.RequestedFocus());
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            node.addEventListener("pointerdown", keepSelection);
            document.addEventListener("keydown", focusActions, true);
            document.addEventListener("selectionchange", actions.selectionChanged);
          }),
          () =>
            Effect.sync(() => {
              node.removeEventListener("pointerdown", keepSelection);
              document.removeEventListener("keydown", focusActions, true);
              document.removeEventListener("selectionchange", actions.selectionChanged);
              actions.dispose();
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

/**
 * apps/web AssistantSelectionToolbar's layout effect: places the toolbar above the selection at the
 * message's edge, measured with the actions it shows, which wrap in a narrow timeline.
 */
export const CiteSelectionMessage = UiSchema.TaggedEnum({
  Reported: { report: CiteSelectionReport },
  PressedCite: {},
  PressedAskInSideChat: {},
  PressedReadFromHere: {},
  FinishedReadFromHere: { id: Schema.String, error: Schema.NullOr(Schema.String) },
  PressedEscape: {},
});

export const CiteSelectionEvents = UiSchema.TaggedEnum({
  Cited: { citation: AssistantCitation },
  /** apps/web's onAskInSideChat: a side chat starts with the selection cited in its unsent draft. */
  AskedInSideChat: { citation: AssistantCitation },
});

const CiteButton = Html.ref("CiteSelectionButton", "button");
const ReadButton = Html.ref("ReadFromHereButton", "button");

/**
 * apps/web's "Read from here": reads a reply aloud from the start of the page's selection, then
 * clears the selection, which also dismisses the toolbar.
 */
class ReadFromSelection extends Command.Service<ReadFromSelection>()(
  "t3/thread/ReadFromSelection",
  {
    args: {
      id: Schema.String,
      markdown: Schema.String,
      settings: ReadAloudSettings,
      /** The reply's host's `windowsDrivePaths` capability, which decides what reads as a file. */
      windowsDrivePaths: Schema.optional(Schema.Boolean),
      /** The reply's server, whose thread links are read as the thread's title. */
      serverOrigin: Schema.optional(Schema.String),
    },
    success: CiteSelectionMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { controller, highlight } = yield* ReadAloud;
      return ({ id, markdown, settings, windowsDrivePaths, serverOrigin }) =>
        Effect.gen(function* () {
          const selection = typeof document === "undefined" ? null : focusedSelection();
          const range =
            selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
          const from =
            range === null
              ? null
              : highlight.sourceAt(id, markdown, range.startContainer, range.startOffset);
          selection?.removeAllRanges();
          yield* Effect.promise(() =>
            controller.start(id, markdown, settings, from ?? undefined, from !== null, undefined, {
              windowsDrivePaths,
              appOrigins: threadLinkOrigins(serverOrigin),
            }),
          );
          const state = controller.getSnapshot();
          return CiteSelectionMessage.FinishedReadFromHere({
            id,
            error: state.id === id && state.status === "error" ? (state.error ?? null) : null,
          });
        });
    }),
  );
}

/** Clears the page's selection once it was cited, which also dismisses the button. */
const ClearSelection = Command.make("t3/thread/ClearSelection", { args: {} }, () =>
  Effect.sync(() => {
    if (typeof document !== "undefined") focusedSelection()?.removeAllRanges();
    return Component.noop;
  }),
);

/**
 * apps/web AssistantSelectionToolbar: text selected in a response gets a floating "Cite" button;
 * pressing it hands on the citation. Place it as a direct child of the timeline's scroller.
 */
export const CiteSelectionToolbar = Html.component({
  name: "CiteSelectionToolbar",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    /**
     * The machine whose keymap the app's shortcuts follow (App's home environment), as apps/web's
     * primaryServerKeybindingsAtom; this view's own when omitted.
     */
    homeEnvironmentId: Schema.optional(EnvironmentId),
    threadId: ThreadId,
    /** The thread's finished replies by message id, which read aloud can read from here. */
    readable: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    /** Offers "Ask in side chat", which emits `AskedInSideChat`. */
    asksInSideChat: Schema.optional(Schema.Boolean),
    /** Another side chat is still starting: "Ask in side chat" keeps the selection for later. */
    sideChatStarting: Schema.optional(Schema.Boolean),
    /** What the chat publishes of apps/web's getShortcutContext, which the shortcut's `when` reads. */
    shortcutValues: ShortcutValues,
    /** The side chat this toolbar is in, or null for the main chat. */
    sideChat: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    shown: Schema.NullOr(
      Schema.Struct({ citation: AssistantCitation, placement: SelectionPlacement }),
    ),
  }),
  message: CiteSelectionMessage,
  events: CiteSelectionEvents,
  reads: { i18n: I18n, serverOrigin: { provider: MarkdownServerOrigin, optional: true } },
  queries: {
    settings: { query: LiveClientSettings, args: () => ({}) },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    // The app's keymap, when another machine holds it than this view's (`config` otherwise).
    homeConfig: {
      query: LiveServerConfig,
      args: (input) => {
        const home = awayHome(input.props.environmentId, input.props.homeEnvironmentId);
        return home === null ? undefined : { environmentId: home };
      },
      restore: false,
    },
  },
  // A selection belongs to the page it was made on.
  restore: false,
})
  .make({
    init: () => ({ shown: null }),
    update: {
      Reported: ($, { report }) =>
        CiteSelectionReport.match(report, {
          Selected: (shown) => $.set({ shown }),
          Cleared: () => ($.model.shown === null ? $ : $.set({ shown: null })),
          RequestedFocus: () => {
            const shown = $.model.shown;
            const citable =
              shown !== null && shown.citation.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH;
            return $.run(
              HtmlCommand.focus(citable ? CiteButton : ReadButton, () => Component.noop, {
                preventScroll: true,
              }),
            );
          },
          PressedCiteShortcut: () => {
            const shown = $.model.shown;
            if (shown === null || shown.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
              return $;
            }
            return $.set({ shown: null })
              .emit(CiteSelectionEvents.Cited({ citation: shown.citation }))
              .run(ClearSelection.make());
          },
        }),
      PressedCite: ($) => {
        const shown = $.model.shown;
        if (shown === null || shown.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
          return $;
        }
        return $.set({ shown: null })
          .emit(CiteSelectionEvents.Cited({ citation: shown.citation }))
          .run(ClearSelection.make());
      },
      PressedAskInSideChat: ($) => {
        const shown = $.model.shown;
        if (
          shown === null ||
          $.props.asksInSideChat !== true ||
          $.props.sideChatStarting === true ||
          shown.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH
        ) {
          return $;
        }
        return $.set({ shown: null })
          .emit(CiteSelectionEvents.AskedInSideChat({ citation: shown.citation }))
          .run(ClearSelection.make());
      },
      PressedReadFromHere: ($) => {
        const shown = $.model.shown;
        const settings = readAloudSettingsOf($.queries.settings);
        const markdown = shown === null ? undefined : $.props.readable?.[shown.citation.messageId];
        if (shown === null || settings === null || markdown === undefined) return $;
        return $.set({ shown: null }).run(
          ReadFromSelection.make({
            id: readAloudId(
              `${$.props.environmentId}:${$.props.threadId}`,
              shown.citation.messageId,
            ),
            markdown,
            settings,
            windowsDrivePaths: Option.getOrUndefined(AsyncResult.value($.queries.config))
              ?.environment.capabilities.windowsDrivePaths,
            serverOrigin: $.reads.serverOrigin ?? undefined,
          }),
        );
      },
      FinishedReadFromHere: ($, { id, error }) =>
        error === null
          ? $
          : $.send(Toast.Owner, readAloudJumpFailed(messagesFor($.reads.i18n.locale), id, error)),
      PressedEscape: ($) => $.set({ shown: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const shown = model.shown;
      const tooLong =
        shown !== null && shown.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
      const settings = readAloudSettingsOf(h.queries.settings);
      // Read aloud reads only finished replies, as the reply's own button does.
      const readable =
        shown !== null &&
        settings !== null &&
        settings.provider !== "off" &&
        h.props.readable?.[shown.citation.messageId] !== undefined;
      const asks = h.props.asksInSideChat === true;
      return h.div
        .class("contents")
        .onMount(
          WatchCiteSelection({
            environmentId: h.props.environmentId,
            threadId: h.props.threadId,
            keybindings: appKeybindingsOf(
              h.props.environmentId,
              h.props.homeEnvironmentId,
              h.queries,
            ),
            shortcutValues: h.props.shortcutValues,
            sideChat: h.props.sideChat,
          }).pipe(Mount.map((report) => CiteSelectionMessage.Reported({ report }))),
        )
        .children(
          shown !== null &&
            h.div
              .attr("role", "toolbar")
              .attr("aria-label", m(msg("Selection actions")))
              .attr("data-cite-selection", "")
              .class(
                "fixed z-50 flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg",
              )
              .onMount(
                PlaceSelectionToolbar({
                  placement: shown.placement,
                  actions: `${tooLong}:${asks}:${readable}`,
                }),
              )
              .on(
                "keydown",
                ({ key }) => (key === "Escape" ? CiteSelectionMessage.PressedEscape() : undefined),
                { preventDefault: true },
              )
              .children(
                Button(h, {
                  size: "sm",
                  variant: "ghost",
                  disabled: tooLong,
                  onPress: CiteSelectionMessage.PressedCite(),
                })
                  .ref(CiteButton)
                  .attr("data-assistant-cite-action", tooLong ? "disabled" : "enabled")
                  .attr(
                    "aria-label",
                    tooLong
                      ? m(msg("Selection is too long to cite"))
                      : m(msg("Cite selection in composer")),
                  )
                  .children(
                    LucideIcon(h, Quote).attr("aria-hidden", "true"),
                    h.span.children(
                      tooLong
                        ? m(msg("Shorten selection"))
                        : m(msg({ context: "verb, button that quotes the selected text" })`Cite`),
                    ),
                  ),
                asks &&
                  Button(h, {
                    size: "sm",
                    variant: "ghost",
                    disabled: tooLong,
                    onPress: CiteSelectionMessage.PressedAskInSideChat(),
                  }).children(
                    LucideIcon(h, MessagesSquare).attr("aria-hidden", "true"),
                    h.span.children(m(msg("Ask in side chat"))),
                  ),
                readable &&
                  Button(h, {
                    size: "sm",
                    variant: "ghost",
                    onPress: CiteSelectionMessage.PressedReadFromHere(),
                  })
                    .ref(ReadButton)
                    .children(
                      LucideIcon(h, Volume2).attr("aria-hidden", "true"),
                      h.span.children(m(msg("Read from here"))),
                    ),
              ),
        );
    },
  })
  .pipe(Component.provide([LiveClientSettings.layer, ReadFromSelection.layer]));

const readAloudSettingsOf = (
  settings: AsyncResult.AsyncResult<{ readonly readAloud: ReadAloudSettings }, unknown>,
) => (AsyncResult.isSuccess(settings) ? settings.value.readAloud : null);

const CITATION_HIGHLIGHT = "t3-assistant-citation";
/** On the root while a cited quote is painted; its `::highlight` rule matches only under it. */
const CITATION_HIGHLIGHT_MARKER = "data-citation-highlights";
const CITATION_HIGHLIGHT_MS = 3000;

/**
 * apps/web AssistantCitationSource: once the cited response renders, scrolls its quoted passage
 * into view and highlights it for a moment, then reports `Revealed`, so the view stops placing it
 * and a remount never reveals the quote again. Mounted on a hidden child of the timeline's
 * scroller.
 */
export const RevealCitation = Mount.makeStream(
  "RevealCitation",
  { args: { href: Schema.String } },
  (node: HTMLElement, initial) =>
    Stream.callback<"Revealed">((events) =>
      Effect.gen(function* () {
        const viewport = node.parentElement;
        const api = highlightApi();
        if (viewport === null) return;
        let observer: MutationObserver | null = null;
        let resizes: ResizeObserver | null = null;
        const stop = () => {
          observer?.disconnect();
          observer = null;
          resizes?.disconnect();
          resizes = null;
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
          // A row can render before it is sized, as a page's frame does, with no DOM change after.
          if (rect.height <= 0) {
            resizes?.observe(source);
            return false;
          }
          const box = viewport.getBoundingClientRect();
          viewport.scrollTop += rect.top - box.top - Math.min(120, viewport.clientHeight / 3);
          // The highlight outlives this mount, which ends as soon as it reports.
          if (range !== null && api !== null) {
            api.registry.set(CITATION_HIGHLIGHT, api.make([range]));
            node.ownerDocument.documentElement.setAttribute(CITATION_HIGHLIGHT_MARKER, "");
            window.setTimeout(() => {
              api.registry.delete(CITATION_HIGHLIGHT);
              node.ownerDocument.documentElement.removeAttribute(CITATION_HIGHLIGHT_MARKER);
            }, CITATION_HIGHLIGHT_MS);
          }
          Queue.offerUnsafe(events, "Revealed");
          return true;
        };
        // The list renders the cited row after its jump lands, so wait for it to appear.
        const start = (href: string) => {
          stop();
          const retry = () => {
            if (reveal(href)) stop();
          };
          resizes = observeOwnResize(viewport, retry);
          observer = new MutationObserver(retry);
          if (href === "" || reveal(href)) return stop();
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
      }),
    ),
);

/**
 * apps/web's minimap sits inside the timeline's scroller, so a wheel over it scrolls like the
 * chat: diagonal swipes included, and scrolling up lets go of the live end.
 */
export const ForwardMinimapWheel = Mount.make(
  "ForwardMinimapWheel",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onWheel = (event: WheelEvent) => {
          if (event.defaultPrevented || event.ctrlKey || event.shiftKey || event.deltaY === 0)
            return;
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
          // The timeline's own wheel listeners decide whether the reader navigated; an untrusted
          // copy never scrolls by itself.
          timeline.dispatchEvent(
            new WheelEvent("wheel", {
              deltaX: event.deltaX,
              deltaY: event.deltaY,
              deltaMode: event.deltaMode,
            }),
          );
        };
        node.addEventListener("wheel", onWheel, { passive: false });
        return onWheel;
      }),
      (onWheel) => Effect.sync(() => node.removeEventListener("wheel", onWheel)),
    ).pipe(Effect.as(Component.noop)),
);

/** apps/web TIMELINE_SELECTION_DRAG_LOCK_CLASS: the composer area, while a timeline drag selects. */
export const TIMELINE_SELECTION_DRAG_LOCK_CLASS =
  "data-timeline-selection-drag:select-none data-timeline-selection-drag:[&_*]:select-none!";

/**
 * apps/web lockSelectionDuringTimelineDrag: a downward drag selection that starts in the thread's
 * timeline stays out of the composer below it, the draft included, until the pointer is let go.
 * Text in the composer stays selectable otherwise.
 */
export const LockSelectionDuringTimelineDrag = Mount.make(
  "LockSelectionDuringTimelineDrag",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const view = node.ownerDocument.defaultView;
        const clear = () => {
          node.removeAttribute("data-timeline-selection-drag");
          view?.removeEventListener("pointerup", clear, true);
          view?.removeEventListener("pointercancel", clear, true);
          view?.removeEventListener("dragstart", clear, true);
          view?.removeEventListener("blur", clear);
        };
        const onPointerDown = (event: PointerEvent) => {
          if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Node)) return;
          const timeline = node
            .closest("[data-thread-view]")
            ?.querySelector("[data-thread-timeline]");
          if (!timeline?.contains(event.target)) return;
          clear();
          node.setAttribute("data-timeline-selection-drag", "");
          view?.addEventListener("pointerup", clear, true);
          view?.addEventListener("pointercancel", clear, true);
          view?.addEventListener("dragstart", clear, true);
          view?.addEventListener("blur", clear);
        };
        node.ownerDocument.addEventListener("pointerdown", onPointerDown, true);
        return () => {
          node.ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
          clear();
        };
      }),
      (stop) => Effect.sync(stop),
    ).pipe(Effect.as(Component.noop)),
);

// apps/web CommandOutputPanel FOLLOW_SLACK_PX: this close to the bottom still counts as following.
const FOLLOW_SLACK_PX = 8;

/**
 * apps/web CommandOutputPanel's follow: the output scroller stays pinned to its end as output
 * arrives, until the reader scrolls up; scrolling back to the end follows again.
 */
export const FollowOutputEnd = Mount.make("FollowOutputEnd", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      if (typeof MutationObserver === "undefined") return null;
      let follow = true;
      const pin = () => {
        if (follow) node.scrollTop = node.scrollHeight;
      };
      const onScroll = () => {
        follow = node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_SLACK_PX;
      };
      const observer = new MutationObserver(pin);
      observer.observe(node, { childList: true, subtree: true, characterData: true });
      node.addEventListener("scroll", onScroll, { passive: true });
      pin();
      return { observer, onScroll };
    }),
    (follow) =>
      Effect.sync(() => {
        if (follow === null) return;
        follow.observer.disconnect();
        node.removeEventListener("scroll", follow.onScroll);
      }),
  ).pipe(Effect.as(Component.noop)),
);

/**
 * apps/web ThreadNowLine's measure: marks the line `data-text-cut-off` while its text does not
 * fit, so actions that only repeat the text show then. New text can overflow without a resize.
 */
export const MarkTextCutOff = Mount.make("MarkTextCutOff", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const measure = () =>
        node.parentElement?.toggleAttribute(
          "data-text-cut-off",
          node.scrollWidth > node.clientWidth,
        );
      measure();
      if (typeof ResizeObserver === "undefined" || typeof MutationObserver === "undefined") {
        return null;
      }
      const resize = observeOwnResize(node, measure);
      resize.observe(node);
      const mutation = new MutationObserver(measure);
      mutation.observe(node, { childList: true, subtree: true, characterData: true });
      return { resize, mutation };
    }),
    (observers) =>
      Effect.sync(() => {
        observers?.resize.disconnect();
        observers?.mutation.disconnect();
      }),
  ).pipe(Effect.as(Component.noop)),
);

/**
 * apps/web's cut-off name tooltip (SidebarThreadGroup, SidebarProjectFolderHeader): the full
 * `text` on hover, only while the name does not fit.
 */
export const TitleWhenCutOff = Mount.make(
  "TitleWhenCutOff",
  { args: { text: Schema.String } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      let text = initial.text;
      const measure = () => {
        if (node.scrollWidth > node.clientWidth) node.setAttribute("title", text);
        else node.removeAttribute("title");
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          measure();
          if (typeof ResizeObserver === "undefined") return null;
          const resize = observeOwnResize(node, measure);
          resize.observe(node);
          return resize;
        }),
        (resize) => Effect.sync(() => resize?.disconnect()),
      );
      // A renamed name keeps its node, so it is measured again with the new text.
      yield* Stream.runForEach(changes, (args) =>
        Effect.sync(() => {
          text = args.text;
          measure();
        }),
      );
      return Component.noop;
    }),
);

/**
 * apps/web BackgroundCommand's measure: marks the parent `data-lines-cut-off` while the clamped
 * node hides lines, so its Show more shows then.
 */
export const MarkLinesCutOff = Mount.make("MarkLinesCutOff", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const measure = () =>
        node.parentElement?.toggleAttribute(
          "data-lines-cut-off",
          node.scrollHeight > node.clientHeight + 1,
        );
      measure();
      if (typeof ResizeObserver === "undefined") return null;
      const resize = observeOwnResize(node, measure);
      resize.observe(node);
      return resize;
    }),
    (resize) => Effect.sync(() => resize?.disconnect()),
  ).pipe(Effect.as(Component.noop)),
);

/**
 * apps/web's focus on entering a thread: the composer (a shown side chat's too) or terminal last
 * focused in it, else the composer. A coarse pointer, a renamed row,
 * focus already inside, or a phone-width window (its resting composer hides the prompt) keep it.
 */
export const FocusOnEnter = Mount.make(
  "FocusOnEnter",
  {
    args: {
      onScreen: Schema.Boolean,
      /** A new count enters again: the route stayed, as on a click on the open thread's row. */
      reentries: Schema.Number,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      if (typeof window === "undefined" || !("addEventListener" in node)) return Component.noop;
      let args = initial;
      let frame = 0;
      let last: { readonly sideChat: string | null } | HTMLElement | null = null;
      const remember = (event: FocusEvent) => {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.closest('[data-workspace-area="composer"]')) {
          last = {
            sideChat:
              target.closest<HTMLElement>("[data-side-chat-pane]")?.dataset.sideChatPane ?? null,
          };
        } else if (target?.matches(".t3-ghostty-input")) last = target;
      };
      const PROMPT = '[data-workspace-area="composer"] [data-composer-prompt]';
      const composer = () =>
        Array.from(node.querySelectorAll<HTMLElement>(PROMPT)).find(
          (prompt) => prompt.closest("[data-side-chat-pane]") === null,
        ) ?? null;
      // The side chat's composer while its pane is the panel's shown tab, not a hidden one.
      const sideChatComposer = (threadId: string) => {
        const pane = node.querySelector<HTMLElement>(
          `[data-side-chat-pane="${CSS.escape(threadId)}"]`,
        );
        return pane === null || pane.closest("[hidden], [inert]") !== null
          ? null
          : pane.querySelector<HTMLElement>(PROMPT);
      };
      const target = () => {
        if (last instanceof HTMLElement && last.isConnected && node.contains(last)) return last;
        if (last !== null && !(last instanceof HTMLElement)) {
          return (last.sideChat === null ? null : sideChatComposer(last.sideChat)) ?? composer();
        }
        return composer();
      };
      const enter = () => {
        cancelAnimationFrame(frame);
        const from = node.ownerDocument.activeElement;
        // A frame later, once the thread shows and a click on its sidebar row has landed. A thread
        // still loading has no composer yet: try again each frame, for about a second, while focus
        // stays where the switch left it.
        const attempt = (left: number) => {
          frame = 0;
          const view = node.ownerDocument.defaultView ?? window;
          if (!args.onScreen || view.matchMedia("(pointer: coarse)").matches) return;
          const active = node.ownerDocument.activeElement;
          if (active !== from || active?.matches("[data-sidebar-row] input")) return;
          if (active !== null && node.contains(active)) return;
          const next = target();
          if (next?.matches("[data-composer-prompt]") && view.matchMedia("(width < 40rem)").matches)
            return;
          if (next !== null) next.focus({ preventScroll: true });
          else if (left > 0) frame = requestAnimationFrame(() => attempt(left - 1));
        };
        frame = requestAnimationFrame(() => attempt(60));
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          node.addEventListener("focusin", remember);
          if (args.onScreen) enter();
        }),
        () =>
          Effect.sync(() => {
            node.removeEventListener("focusin", remember);
            cancelAnimationFrame(frame);
          }),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          const entered = next.onScreen && (!args.onScreen || next.reentries !== args.reentries);
          args = next;
          if (entered) enter();
        }),
      );
      return Component.noop;
    }),
);

const remPx = (view: Window, value: string) => {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  return value.trim().endsWith("rem")
    ? amount * Number.parseFloat(view.getComputedStyle(view.document.documentElement).fontSize)
    : amount;
};

// apps/web's panelWidthTransitions: only the layout panels; seeking unrelated transitions can
// change their lifecycle.
const panelWidthTransitions = (node: HTMLElement) =>
  Array.from(
    node.closest("[data-panel-animations]")?.querySelectorAll("[data-layout-panel]") ?? [],
  ).flatMap((panel) =>
    panel
      .getAnimations()
      .filter(
        (animation): animation is CSSTransition =>
          animation instanceof CSSTransition &&
          animation.transitionProperty === "width" &&
          animation.playState === "running",
      ),
  );

// apps/web's measureTransitionWidths: seeks each transition to both ends. Opposite panel
// transitions can reach their narrowest points at different times.
const measureTransitionWidths = (node: HTMLElement, transitions: ReadonlyArray<CSSTransition>) => {
  const times = transitions.map((animation) => animation.currentTime);
  const endTimes = transitions.map((animation) =>
    Number(animation.effect?.getComputedTiming().endTime ?? 0),
  );
  transitions.forEach((animation, index) => {
    animation.currentTime = 0;
    const startWidth = node.clientWidth;
    animation.currentTime = endTimes[index] ?? 0;
    if (startWidth < node.clientWidth) animation.currentTime = 0;
  });
  const narrowestWidth = node.clientWidth;
  transitions.forEach((animation, index) => {
    animation.currentTime = endTimes[index] ?? 0;
  });
  const endWidth = node.clientWidth;
  transitions.forEach((animation, index) => {
    animation.currentTime = times[index] ?? null;
  });
  return { narrowestWidth, endWidth };
};

/**
 * apps/web's ChatCanvas measurement: writes the canvas width the lane CSS works from, and reports
 * whether the inline details card fits beside a 40rem chat column throughout any running panel
 * width transition; when it doesn't, the card opens as a popover instead.
 */
export const TrackChatCanvas = Mount.makeStream(
  "TrackChatCanvas",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<{ readonly fits: boolean; readonly tall: boolean }>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const view = node.ownerDocument.defaultView ?? window;
          let reported = "";
          let disposed = false;
          // Seeking forces layout, so it runs once when a transition starts, not every frame.
          let transition:
            | (LaneTransition & {
                readonly animations: ReadonlyArray<CSSTransition>;
                readonly narrowestWidth: number;
              })
            | null = null;
          let last: { readonly width: number; readonly transition: LaneTransition | null } | null =
            null;
          const measure = () => {
            const width = node.clientWidth;
            // A kept-alive thread in the background measures 0; its last layout stands.
            if (width === 0) return;
            const timeline = node.querySelector<HTMLElement>("[data-thread-timeline]");
            const gutter = timeline ? (timeline.offsetWidth - timeline.clientWidth) / 2 : 0;
            const styles = view.getComputedStyle(node);
            // apps/web resolveThreadDetailsCardLayout: below 160px of height, above a floating
            // preview that overlaps it (--details-card-pip-top) or in a short window, the card
            // opens as a popover instead.
            const header = node.querySelector<HTMLElement>(":scope > [data-chat-header]");
            const top = (header ? header.offsetTop + header.offsetHeight : 0) + 12;
            const preview = Number.parseFloat(
              node.style.getPropertyValue("--details-card-pip-top"),
            );
            const below = node.clientHeight - top - 12;
            const tall =
              (Number.isFinite(preview) ? Math.min(below, preview - top - 12) : below) >= 160;
            const lane: CanvasLane = {
              padding: remPx(
                view,
                view.matchMedia("(min-width: 640px)").matches ? "3rem" : "0.75rem",
              ),
              maxChatWidth: remPx(view, styles.getPropertyValue("--chat-content-max-width")),
              minChatWidth: remPx(view, "40rem"),
              cardWidth: remPx(view, styles.getPropertyValue("--thread-details-panel-width")),
              roomy: below >= 160,
            };
            const animations = panelWidthTransitions(node);
            if (
              animations.length !== (transition?.animations.length ?? 0) ||
              animations.some((animation, index) => animation !== transition?.animations[index])
            ) {
              const sampled =
                animations.length > 0 ? measureTransitionWidths(node, animations) : null;
              // A transition that replaces a running one starts from the frame it interrupted;
              // one that starts before the first frame starts where it will end.
              const settling = sampled && {
                animations,
                endWidth: sampled.endWidth,
                narrowestWidth: transition
                  ? Math.min(sampled.narrowestWidth, transition.narrowestWidth)
                  : sampled.narrowestWidth,
                from: cardLaneAnchor(
                  lane,
                  last?.width ?? sampled.endWidth,
                  last?.transition ?? null,
                ),
              };
              transition = settling;
              // The last resize can arrive while the transitions still count as running.
              if (settling) {
                void Promise.allSettled(animations.map((animation) => animation.finished)).then(
                  () => {
                    if (!disposed && transition === settling) measure();
                  },
                );
              }
            }
            last = { width, transition };
            // While a panel animates the canvas, the card fits only if it fits at both ends.
            const fits = cardFitsAt(lane, Math.min(transition?.narrowestWidth ?? width, width));
            // Batch all writes after reads so measuring doesn't force extra layouts.
            const write = (name: string, value: string) => {
              if (node.style.getPropertyValue(name) !== value) node.style.setProperty(name, value);
            };
            write("--chat-canvas-width", `${width}px`);
            write("--chat-timeline-gutter", `${gutter}px`);
            if (transition) {
              const waiting = waitingCardLane(lane, width, transition);
              write("--chat-card-reserve", waiting.liveCardReserve);
              write("--chat-lane-max-left", `${waiting.maxChatLeft}px`);
            }
            // The lane CSS switches on these in the frame they change; the view's own update
            // lands frames later, which would make the chat jump as a transition starts.
            node.toggleAttribute("data-canvas-fits", fits);
            node.toggleAttribute("data-canvas-transition", transition !== null);
            const key = `${fits}:${tall}`;
            if (key !== reported) {
              reported = key;
              Queue.offerUnsafe(queue, { fits, tall });
            }
          };
          // The observer's first report comes after layout, before paint, so the mount doesn't force
          // a layout of the view it is still building.
          const observer = new view.ResizeObserver(measure);
          observer.observe(node);
          const preview = new MutationObserver(measure);
          preview.observe(node, { attributes: true, attributeFilter: ["style"] });
          // A layout panel opening, shutting or maximizing resizes the canvas. Measuring right
          // after that change, not at the resize report, which can land a frame or more later,
          // lays the lane out before anything reads or paints it.
          const panels = new MutationObserver(measure);
          const row = node.parentElement;
          if (row) {
            panels.observe(row, { childList: true });
            // The new-thread view hosts the panel beside the canvas's section, a level up.
            if (row.parentElement) panels.observe(row.parentElement, { childList: true });
            preview.observe(row, {
              attributes: true,
              subtree: true,
              attributeFilter: ["inert", "data-maximized", "data-sheet"],
            });
          }
          return {
            stop: () => {
              disposed = true;
              observer.disconnect();
              preview.disconnect();
              panels.disconnect();
            },
          };
        }),
        ({ stop }) => Effect.sync(stop),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

const UP_KEYS = new Set(["PageUp", "Home", "ArrowUp"]);
// Controls where Space / Shift+Space activates the widget instead of scrolling the viewport.
const SPACE_ACTIVATED_SELECTOR = [
  "button",
  "summary",
  "audio[controls]",
  "video[controls]",
  '[role="application"]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");

/** A key that scrolls up: an up key alone, or Shift+Space outside a control Space presses. */
export function scrollsUp(event: {
  readonly key: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly target: EventTarget | null;
}): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  if (event.key === " ") {
    return (
      event.shiftKey &&
      !(
        event.target !== null &&
        event.target instanceof Element &&
        event.target.closest(SPACE_ACTIVATED_SELECTOR) !== null
      )
    );
  }
  return UP_KEYS.has(event.key) && !event.shiftKey;
}
// Wide enough for an overlay scrollbar, which takes no layout space.
const SCROLLBAR_HIT_PX = 16;

/** The element that scrolls `node`: the closest match of `selector`, else the nearest scroller. */
const scrollerOf = (node: HTMLElement, selector: string | null): HTMLElement | null => {
  if (selector !== null) return node.closest<HTMLElement>(selector);
  for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
};

/**
 * apps/web's timeline navigation: the reader moving the timeline up, by wheel, touch, the
 * scrollbar, a scroll key or a text selection dragged past its top, which lets go of the live
 * end. Growth below and the list's own scrolling are not the reader's, so they never let go.
 */
export const TrackTimelineNavigation = Mount.makeStream(
  "TrackTimelineNavigation",
  {
    args: {
      scrollContainer: Schema.NullOr(Schema.String),
      /** History above the loaded rows, which the composer's Home key loads before scrolling. */
      hasEarlier: Schema.Boolean,
      /** Each new value eases the timeline to its start, as apps/web's `scrollToStart`. */
      startRequest: Schema.Number,
      /** The thread's own scroll request; a new one stops easing to the start. */
      scrollRequest: Schema.Number,
    },
  },
  (node: HTMLElement, initial, changes) =>
    // "home": the composer's Home key, which goes to the conversation's start, history included.
    Stream.callback<"navigated" | "home">(
      Effect.fnUntraced(function* (queue) {
        const scroller =
          typeof window === "undefined" || !("closest" in node)
            ? null
            : scrollerOf(node, initial.scrollContainer);
        if (scroller === null) return;
        // A pop-out's frames: the main window's stop while it is hidden.
        const frames = scroller.ownerDocument.defaultView ?? window;
        let args = initial;
        let onChange = (_next: typeof initial) => {};
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const overflows = () => scroller.scrollHeight > scroller.clientHeight + 1;
            const smoothBehavior = () =>
              scroller.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)")
                .matches === true
                ? "instant"
                : "smooth";
            // Rows measured on the way up change the height above, which can stop a smooth scroll
            // short of the top, so it goes again once the scroller rests, as apps/web settles it.
            let toStart: { frame: number; last: number; still: number; tries: number } | null =
              null;
            const cancelToStart = () => {
              if (toStart !== null) frames.cancelAnimationFrame(toStart.frame);
              toStart = null;
            };
            const settleToStart = () => {
              if (toStart === null) return;
              const top = scroller.scrollTop;
              if (top <= 1) return cancelToStart();
              toStart.still = Math.abs(top - toStart.last) < 0.5 ? toStart.still + 1 : 0;
              toStart.last = top;
              if (toStart.still >= 3) {
                if (toStart.tries >= START_SCROLL_TRIES) return cancelToStart();
                toStart.tries++;
                toStart.still = 0;
                scroller.scrollTo({ top: 0, behavior: smoothBehavior() });
              }
              toStart.frame = frames.requestAnimationFrame(settleToStart);
            };
            const easeToStart = () => {
              cancelToStart();
              // A frame later, once rows the history load added are laid out.
              toStart = {
                frame: frames.requestAnimationFrame(() => {
                  if (toStart === null) return;
                  toStart.last = scroller.scrollTop;
                  scroller.scrollTo({ top: 0, behavior: smoothBehavior() });
                  toStart.frame = frames.requestAnimationFrame(settleToStart);
                }),
                last: scroller.scrollTop,
                still: 0,
                tries: 0,
              };
            };
            onChange = (next) => {
              const previous = args;
              args = next;
              if (next.scrollRequest !== previous.scrollRequest) cancelToStart();
              if (next.startRequest !== previous.startRequest) easeToStart();
            };
            const navigated = () => {
              if (overflows()) Queue.offerUnsafe(queue, "navigated");
            };
            // Chromium can keep autoscrolling after a middle-button release. A press alone must
            // not let go of the live end, so it waits for the timeline itself to move up.
            let middleScrollPending = false;
            const cancelMiddleScroll = () => {
              middleScrollPending = false;
            };
            const wheel = (event: WheelEvent) => {
              cancelToStart();
              cancelMiddleScroll();
              if (!event.ctrlKey && event.deltaY < 0) navigated();
            };
            const touch = () => {
              cancelToStart();
              navigated();
            };
            // A selection dragged past the top scrolls with no wheel, key or touch event, so that
            // scroll counts while the mouse button that started the selection is held.
            let mouseHeld = false;
            let lastTop = 0;
            const release = () => {
              mouseHeld = false;
            };
            const selectingText = () => {
              const selection = scroller.ownerDocument.getSelection();
              return (
                mouseHeld &&
                selection !== null &&
                !selection.isCollapsed &&
                scroller.contains(selection.anchorNode)
              );
            };
            const scrolled = () => {
              if (!mouseHeld && !middleScrollPending) return;
              const top = scroller.scrollTop;
              if (top < lastTop && (middleScrollPending || selectingText())) {
                cancelMiddleScroll();
                navigated();
              }
              lastTop = top;
            };
            const pointer = (event: PointerEvent) => {
              cancelToStart();
              mouseHeld = event.button === 0 && event.pointerType === "mouse";
              middleScrollPending =
                event.pointerType === "mouse" &&
                event.button === 1 &&
                isElementOfAnyWindow(event.target) &&
                !event.target.closest("a[href]");
              if (mouseHeld || middleScrollPending) lastTop = scroller.scrollTop;
              const onScrollbar =
                event.target === scroller &&
                scroller.getBoundingClientRect().right - event.clientX <=
                  Math.max(SCROLLBAR_HIT_PX, scroller.offsetWidth - scroller.clientWidth);
              if (onScrollbar) navigated();
            };
            // Clicking message text can leave focus on body, so scroll keys count from there too.
            const key = (event: KeyboardEvent) => {
              cancelMiddleScroll();
              if (!scrollsUp(event) || event.defaultPrevented) return;
              const target = event.target;
              if (
                target !== scroller.ownerDocument.body &&
                !(isElementOfAnyWindow(target) && scroller.contains(target))
              ) {
                return;
              }
              // A popped-out thread's nodes belong to that window, where `instanceof` reads false.
              if (
                isElementOfAnyWindow(target) &&
                target.closest("input, textarea, [contenteditable]")
              )
                return;
              navigated();
            };
            // apps/web's composer page keys: PageUp/PageDown in this view's composer page the
            // timeline once the prompt itself can't scroll that way.
            const viewRoot = (element: Element) =>
              element.closest("[data-side-chat-pane], [data-thread-view]");
            const ownRoot = viewRoot(scroller);
            const composerTarget = (target: EventTarget | null) =>
              ownRoot !== null &&
              isElementOfAnyWindow(target) &&
              target.closest("[data-chat-composer-surface]") !== null &&
              viewRoot(target) === ownRoot
                ? target
                : null;
            const holdsText = (target: Element) =>
              target.localName === "textarea" || target.localName === "input"
                ? (target as HTMLTextAreaElement | HTMLInputElement).value.length > 0
                : (target as HTMLElement).isContentEditable === true &&
                  (target.textContent ?? "").length > 0;
            const composerOverlap = () => {
              const surface = ownRoot?.querySelector("[data-chat-composer-surface]");
              if (!surface) return 0;
              const overlap =
                scroller.getBoundingClientRect().bottom - surface.getBoundingClientRect().top;
              return Math.max(0, overlap);
            };
            const pages = createPageScrollController({
              getContainer: () => scroller,
              env: getPageScrollEnv(frames),
              getScrollPaddingBottomPx: composerOverlap,
              onScrollStart: (pageKey) => {
                const atEnd =
                  scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1;
                if (pageKey === "PageUp" || !atEnd) navigated();
              },
            });
            const promptScroller = (element: Element) => {
              for (
                let current: Element | null = element;
                current !== null && current.closest("[data-chat-composer-surface]") !== null;
                current = current.parentElement
              ) {
                if (
                  current.scrollHeight > current.clientHeight + 1 &&
                  /(auto|scroll)/.test(getComputedStyle(current).overflowY)
                ) {
                  return current;
                }
              }
              return null;
            };
            const pageKeyDown = (event: KeyboardEvent) => {
              const target = composerTarget(event.target);
              if (target === null) return;
              if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) pages.releaseActiveKey();
              // apps/web: Home and End in an empty composer go to the conversation's start or end;
              // in a draft they move the caret.
              if (
                (event.key === "Home" || event.key === "End") &&
                !holdsText(target) &&
                !event.defaultPrevented &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey
              ) {
                pages.releaseActiveKey();
                // A timeline with nothing to scroll or load leaves the keys to the prompt's caret.
                if (!overflows() && !args.hasEarlier) return;
                event.preventDefault();
                if (event.repeat) return;
                if (event.key === "Home") {
                  Queue.offerUnsafe(queue, "home");
                  return;
                }
                cancelToStart();
                scroller.scrollTo({ top: scroller.scrollHeight, behavior: smoothBehavior() });
                return;
              }
              if (event.key !== "PageUp" && event.key !== "PageDown") return;
              cancelToStart();
              const prompt = promptScroller(target);
              const pageKey = getTimelinePageScrollKey({
                altKey: event.altKey,
                clientHeight: prompt?.clientHeight ?? 0,
                ctrlKey: event.ctrlKey,
                defaultPrevented: event.defaultPrevented,
                isComposing: event.isComposing,
                key: event.key,
                keyCode: event.keyCode,
                metaKey: event.metaKey,
                scrollHeight: prompt?.scrollHeight ?? 0,
                scrollTop: prompt?.scrollTop ?? 0,
                shiftKey: event.shiftKey,
              });
              if (pageKey === null) {
                pages.releaseActiveKey();
                return;
              }
              event.preventDefault();
              pages.handleKeyDown(pageKey);
            };
            const pageKeyUp = (event: KeyboardEvent) => pages.handleKeyUp(event.key);
            const pageBlur = (event: FocusEvent) => {
              if (composerTarget(event.target) !== null) pages.releaseActiveKey();
            };
            scroller.ownerDocument.addEventListener("keydown", pageKeyDown);
            scroller.ownerDocument.addEventListener("keyup", pageKeyUp);
            scroller.ownerDocument.addEventListener("focusout", pageBlur);
            scroller.addEventListener("wheel", wheel, { passive: true });
            scroller.addEventListener("touchmove", touch, { passive: true });
            scroller.addEventListener("pointerdown", pointer, { passive: true });
            scroller.addEventListener("scroll", scrolled, { passive: true });
            const view = scroller.ownerDocument.defaultView;
            view?.addEventListener("pointerup", release, true);
            view?.addEventListener("pointercancel", release, true);
            view?.addEventListener("pointerdown", cancelMiddleScroll, true);
            view?.addEventListener("pointercancel", cancelMiddleScroll, true);
            view?.addEventListener("blur", cancelMiddleScroll);
            scroller.ownerDocument.addEventListener("keydown", key);
            return () => {
              cancelToStart();
              scroller.removeEventListener("wheel", wheel);
              scroller.removeEventListener("touchmove", touch);
              scroller.removeEventListener("pointerdown", pointer);
              scroller.removeEventListener("scroll", scrolled);
              view?.removeEventListener("pointerup", release, true);
              view?.removeEventListener("pointercancel", release, true);
              view?.removeEventListener("pointerdown", cancelMiddleScroll, true);
              view?.removeEventListener("pointercancel", cancelMiddleScroll, true);
              view?.removeEventListener("blur", cancelMiddleScroll);
              scroller.ownerDocument.removeEventListener("keydown", key);
              scroller.ownerDocument.removeEventListener("keydown", pageKeyDown);
              scroller.ownerDocument.removeEventListener("keyup", pageKeyUp);
              scroller.ownerDocument.removeEventListener("focusout", pageBlur);
              pages.dispose();
            };
          }),
          (release) => Effect.sync(release),
        );
        yield* Stream.runForEach(changes, (next) => Effect.sync(() => onChange(next))).pipe(
          Effect.forkScoped,
        );
      }),
    ),
);

const START_SCROLL_TRIES = 6;

/** Where the timeline's history ends: what `PrefetchEarlierHistory` loads toward. */
export const HistoryEdge = Schema.Struct({
  hasEarlier: Schema.Boolean,
  loading: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** The oldest loaded row, which changes when a page lands above it and not on live appends. */
  leadingRowId: Schema.NullOr(Schema.String),
  /** Gaps a jump left, each drawn as an element marked `data-history-gap` with its seam. */
  gaps: Schema.Array(Schema.Struct({ seamItemId: Schema.String, atEnd: Schema.Boolean })),
  /** The list is placing itself, holding a turn, or a find or citation is moving it. */
  suppressed: Schema.Boolean,
});

/**
 * apps/web's scroll history prefetch: as the reader nears the top, or a gap a jump left, the
 * next page loads ahead of them, by the shared rules of `transitionThreadHistoryAutoLoad`.
 * Reports the page to load: null for the one above the top, else the gap's seam.
 */
export const PrefetchEarlierHistory = Mount.makeStream(
  "PrefetchEarlierHistory",
  {
    args: {
      threadId: ThreadId,
      scrollContainer: Schema.NullOr(Schema.String),
      edge: HistoryEdge,
    },
  },
  (node: HTMLElement, initial, changes) =>
    Stream.callback<string | null>(
      Effect.fnUntraced(function* (queue) {
        if (typeof window === "undefined" || !("closest" in node)) return;
        const scroller = scrollerOf(node, initial.scrollContainer);
        if (scroller === null) return;
        // A pop-out's frames: the main window's stop while it is hidden.
        const frames = scroller.ownerDocument.defaultView ?? window;
        let args = initial;
        let state = INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE;
        let frame: number | null = null;
        let pendingType: "scroll" | "sync" | null = null;
        const canSkipIdleRead = () =>
          !args.edge.hasEarlier && args.edge.gaps.length === 0 && state.phase === "idle";
        const gapOffset = (seamItemId: string, atEnd: boolean) => {
          const gap = [...scroller.querySelectorAll<HTMLElement>("[data-history-gap]")].find(
            (element) => element.dataset["historyGap"] === seamItemId,
          );
          if (gap === undefined) return atEnd ? scroller.scrollHeight : Number.NaN;
          return (
            gap.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top +
            scroller.scrollTop
          );
        };
        const dispatch = (type: "scroll" | "intent-up" | "sync" | "layout-settled") => {
          const { edge } = args;
          if ((type === "scroll" || type === "sync") && canSkipIdleRead()) return;
          const next = transitionThreadHistoryAutoLoad(state, {
            type,
            viewport: {
              scrollOffset: scroller.scrollTop,
              viewportSize: scroller.clientHeight,
              contentSize: scroller.scrollHeight,
              timestampMs: performance.now(),
              suppressed: edge.suppressed,
            },
            boundary: {
              hasMoreHistory: edge.hasEarlier,
              loading: edge.loading,
              error: edge.error,
              leadingItemId: edge.leadingRowId,
              gaps: edge.gaps.map(({ seamItemId, atEnd }) => ({
                seamItemId,
                offset: gapOffset(seamItemId, atEnd),
              })),
            },
          });
          state = next.state;
          if (next.effect?.type === "load") {
            const target = next.effect.target;
            Queue.offerUnsafe(queue, target.kind === "top" ? null : target.seamItemId);
          }
        };
        const cancelFrame = () => {
          if (frame !== null) frames.cancelAnimationFrame(frame);
          frame = null;
          pendingType = null;
        };
        // A landed page settles once the list has laid it out, the frame after.
        const settleLater = () => {
          if (state.phase !== "settling") return;
          if (frame !== null) frames.cancelAnimationFrame(frame);
          pendingType = null;
          frame = frames.requestAnimationFrame(() => {
            frame = null;
            if (state.phase === "settling") dispatch("layout-settled");
          });
        };
        // Reads run in rAF so scroll and prop updates never force layout mid-patch.
        const scheduleDispatch = (type: "scroll" | "sync") => {
          if (canSkipIdleRead()) return;
          if (pendingType === "scroll" && type === "sync") {
            // Keep scroll priority if both arrive before the next frame.
          } else {
            pendingType = type;
          }
          if (frame !== null) return;
          frame = frames.requestAnimationFrame(() => {
            const nextType = pendingType ?? "sync";
            frame = null;
            pendingType = null;
            dispatch(nextType);
            settleLater();
          });
        };
        const atTop = () => scroller.scrollTop <= 1;
        const onScroll = () => scheduleDispatch("scroll");
        const onWheel = (event: WheelEvent) => {
          if (canSkipIdleRead()) return;
          if (!event.ctrlKey && event.deltaY < 0 && atTop()) dispatch("intent-up");
        };
        const onKey = (event: KeyboardEvent) => {
          if (canSkipIdleRead()) return;
          if (scrollsUp(event) && !event.defaultPrevented && atTop()) dispatch("intent-up");
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            scroller.addEventListener("scroll", onScroll, { passive: true });
            scroller.addEventListener("wheel", onWheel, { passive: true });
            scroller.ownerDocument.addEventListener("keydown", onKey);
          }),
          () =>
            Effect.sync(() => {
              cancelFrame();
              scroller.removeEventListener("scroll", onScroll);
              scroller.removeEventListener("wheel", onWheel);
              scroller.ownerDocument.removeEventListener("keydown", onKey);
            }),
        );
        // A frame later, once the new view is laid out, so the mount doesn't force that layout.
        scheduleDispatch("sync");
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            if (next.threadId !== args.threadId) {
              cancelFrame();
              state = transitionThreadHistoryAutoLoad(state, { type: "reset" }).state;
            }
            args = next;
            scheduleDispatch("sync");
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

/**
 * Closes the details card's popover on a press outside it or Escape, as apps/web's Base UI
 * popover does. Its own menus portal out, and the toggle handles itself.
 */
export const DismissDetailsPopover = Mount.makeStream(
  "DismissDetailsPopover",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const document = node.ownerDocument;
          const outside = (target: EventTarget | null) =>
            target instanceof Element &&
            !node.contains(target) &&
            target.closest(
              "[data-panel-layout-controls], [data-slot=popup-positioner], [role=dialog]",
            ) === null;
          const onPointerDown = (event: PointerEvent) => {
            if (outside(event.target)) Queue.offerUnsafe(queue, undefined);
          };
          const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.defaultPrevented)
              Queue.offerUnsafe(queue, undefined);
          };
          document.addEventListener("pointerdown", onPointerDown, true);
          document.addEventListener("keydown", onKeyDown);
          return { onPointerDown, onKeyDown };
        }),
        ({ onPointerDown, onKeyDown }) =>
          Effect.sync(() => {
            node.ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
            node.ownerDocument.removeEventListener("keydown", onKeyDown);
          }),
      ).pipe(Effect.andThen(Effect.never)),
    ),
);

/**
 * The room below the end that lets the anchored message reach the top of the timeline, as
 * apps/web's anchored end space: the viewport's height less what already follows the message,
 * so it shrinks to nothing as the reply fills the view. A timeline that fits its view gets none,
 * as apps/web's moves nothing there.
 */
/**
 * apps/web MessagesTimeline's preserveReadingPosition: a panel or window resize keeps the line
 * the reader was on, unless the timeline follows its end, holds a sent message, or a find or a
 * cited message places it.
 */
export const KeepReadingPosition = Mount.make(
  "KeepReadingPosition",
  { args: { enabled: Schema.Boolean } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      let enabled = initial.enabled;
      const reading = yield* Effect.acquireRelease(
        Effect.sync(() => preserveReadingPosition(node, () => enabled)),
        ({ stop }) => Effect.sync(stop),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          // As when the wheel lets go of following the end: that scroll was read while disabled.
          if (next.enabled && !enabled) reading.enabled();
          enabled = next.enabled;
        }),
      );
      return Component.noop;
    }),
);

export const AnchorEndSpace = Mount.make(
  "AnchorEndSpace",
  { args: { anchorKey: Schema.String, scrollContainer: Schema.NullOr(Schema.String) } },
  (node: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      if (typeof window === "undefined" || !("closest" in node)) return Component.noop;
      let args = initial;
      const list = node.closest<HTMLElement>('[data-slot="virtual-list"]');
      const scroller = scrollerOf(node, args.scrollContainer);
      if (list === null || scroller === null) return Component.noop;
      let overflowed: boolean | null = null;
      const fit = () => {
        const anchor = list.querySelector<HTMLElement>(
          `[data-key="${CSS.escape(args.anchorKey)}"]`,
        );
        if (anchor === null) return;
        const current = node.offsetHeight;
        overflowed ??= scroller.scrollHeight - current > scroller.clientHeight + 1;
        if (!overflowed) return;
        const box = scroller.getBoundingClientRect();
        const anchorTop = anchor.getBoundingClientRect().top - box.top + scroller.scrollTop;
        const reach = scroller.scrollHeight - current - scroller.clientHeight;
        const next = Math.max(0, Math.ceil(anchorTop - reach));
        if (Math.abs(next - current) >= 1) node.style.height = `${next}px`;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const observer = observeOwnResize(list, fit);
          observer.observe(list);
          observer.observe(scroller);
          fit();
          return observer;
        }),
        (observer) => Effect.sync(() => observer.disconnect()),
      );
      yield* Stream.runForEach(changes, (next) =>
        Effect.sync(() => {
          if (next.anchorKey !== args.anchorKey) overflowed = null;
          args = next;
          fit();
        }),
      );
      return Component.noop;
    }),
);

const MIN_OUTPUT_HEIGHT = 16;
const MAX_OUTPUT_HEIGHT = 640;

/**
 * apps/web CommandOutputPanel's OutputResizeHandle, on the separator after the output: drag it,
 * or use the arrow keys, Home and End, to size the output; a double click or Enter resets it.
 */
export const ResizeCommandOutput = Mount.make(
  "ResizeCommandOutput",
  { args: {} },
  (node: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const output = node.previousElementSibling;
        if (!(output instanceof HTMLElement)) return null;
        const view = node.ownerDocument.defaultView;
        const bounds = () => {
          const min = MIN_OUTPUT_HEIGHT + output.offsetHeight - output.clientHeight;
          const max = Math.min(MAX_OUTPUT_HEIGHT, Math.floor((view?.innerHeight ?? 1000) * 0.6));
          return { min, max: Math.max(min, max) };
        };
        const describe = () => {
          const { min, max } = bounds();
          node.setAttribute("aria-valuemin", String(min));
          node.setAttribute("aria-valuemax", String(Math.max(output.offsetHeight, max)));
          node.setAttribute("aria-valuenow", String(output.offsetHeight));
        };
        const resize = (height: number | null) => {
          if (height === null) {
            output.style.removeProperty("height");
            output.style.removeProperty("max-height");
          } else {
            const { min, max } = bounds();
            output.style.height = `${Math.max(min, Math.min(max, height))}px`;
            output.style.maxHeight = "60dvh";
          }
          describe();
        };
        let drag: {
          readonly pointerId: number;
          readonly pointerType: string;
          readonly offset: number;
        } | null = null;
        const onPointerDown = (event: PointerEvent) => {
          if (event.button !== 0 || drag !== null) return;
          node.setPointerCapture(event.pointerId);
          drag = {
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            offset: event.clientY - output.offsetHeight,
          };
        };
        const onPointerMove = (event: PointerEvent) => {
          if (drag !== null && isPressMove(drag, event)) resize(event.clientY - drag.offset);
        };
        const onLostCapture = (event: PointerEvent) => {
          if (drag?.pointerId === event.pointerId) drag = null;
        };
        const onDoubleClick = () => resize(null);
        const onKeyDown = (event: KeyboardEvent) => {
          const { min, max } = bounds();
          const height = output.offsetHeight;
          const next =
            event.key === "ArrowUp"
              ? height - 16
              : event.key === "ArrowDown"
                ? height + 16
                : event.key === "Home"
                  ? min
                  : event.key === "End"
                    ? max
                    : event.key === "Enter"
                      ? null
                      : undefined;
          if (next === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          resize(next);
        };
        node.addEventListener("pointerdown", onPointerDown);
        node.addEventListener("pointermove", onPointerMove);
        node.addEventListener("lostpointercapture", onLostCapture);
        node.addEventListener("dblclick", onDoubleClick);
        node.addEventListener("keydown", onKeyDown);
        const observer =
          typeof ResizeObserver === "undefined" ? null : observeOwnResize(output, describe);
        observer?.observe(output);
        describe();
        return () => {
          observer?.disconnect();
          node.removeEventListener("pointerdown", onPointerDown);
          node.removeEventListener("pointermove", onPointerMove);
          node.removeEventListener("lostpointercapture", onLostCapture);
          node.removeEventListener("dblclick", onDoubleClick);
          node.removeEventListener("keydown", onKeyDown);
        };
      }),
      (stop) => Effect.sync(() => stop?.()),
    ).pipe(Effect.as(Component.noop)),
);
