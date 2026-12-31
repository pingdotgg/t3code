// apps/web's lib/workspaceFocus.ts: F6 and Shift+F6 move focus between the workspace's areas
// (sidebar, conversation, composer, details, panel, terminal), each marked with
// `data-workspace-area` and ordered by `data-workspace-order`. Focus history holds elements, so
// it lives in the WorkspaceFocus service App provides rather than in a model.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  isHTMLElementOfAnyWindow,
  onPopoutWindowsChange,
  openPopoutWindows,
} from "../../lib/ownerWindow.ts";

const AREA_SELECTOR = "[data-workspace-area]";
const SIDE_CHAT_PANE_SELECTOR = "[data-side-chat-pane]";
const DIALOG_SELECTOR =
  '[role="dialog"]:not([aria-modal="false"]), [role="alertdialog"]:not([aria-modal="false"]), [aria-modal="true"], dialog[open]';
const FOCUS_BOUNDARY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-slot$="-popup"]:not([data-slot="tooltip-popup"]):not([role="tooltip"])';
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]';

/** The attributes that make an element one stop in the F6 cycle. */
export const workspaceAreaAttrs = (name: string, order: number) =>
  ({ "data-workspace-area": name, "data-workspace-order": String(order), tabindex: "-1" }) as const;

function isVisible(element: HTMLElement): boolean {
  if (
    !element.isConnected ||
    element.closest('[hidden], [inert], [data-closed], [aria-hidden="true"]')
  )
    return false;
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
}

function scrollingAncestors(target: HTMLElement): ReadonlyArray<HTMLElement> {
  const scrollers: Array<HTMLElement> = [];
  for (let element = target.parentElement; element; element = element.parentElement) {
    const { overflowY } = getComputedStyle(element);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      element.scrollHeight > element.clientHeight
    )
      scrollers.push(element);
  }
  return scrollers;
}

function isInScrollView(target: HTMLElement): boolean {
  const rect = target.getBoundingClientRect();
  return scrollingAncestors(target).every((scroller) => {
    const box = scroller.getBoundingClientRect();
    return rect.bottom > box.top && rect.top < box.bottom;
  });
}

/**
 * apps/web's canReturnFocusTo: focus can go back to an element without surprising the user while
 * it is still in a visible workspace area and in view, so no list scrolls.
 */
export const canReturnFocusTo = (element: HTMLElement): boolean =>
  element.closest(AREA_SELECTOR) !== null && isVisible(element) && isInScrollView(element);

function focusArea(
  area: HTMLElement,
  lastFocused: ReadonlyMap<string, HTMLElement>,
  keepScroll = false,
): boolean {
  const name = area.dataset.workspaceArea ?? "";
  const belongs = (element: HTMLElement) =>
    element.closest(AREA_SELECTOR) === area &&
    isVisible(element) &&
    !element.matches(":disabled") &&
    (!keepScroll || isInScrollView(element));
  const previous = lastFocused.get(name);
  const preferred = Array.from(
    area.querySelectorAll<HTMLElement>(
      '[data-workspace-focus-default], [data-sidebar-row][aria-current="page"], [contenteditable="true"]',
    ),
  ).find(belongs);
  const fallback = Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
    (element) => element.tabIndex >= 0 && belongs(element),
  );
  for (const target of [
    previous && belongs(previous) ? previous : undefined,
    preferred,
    fallback,
    area,
  ]) {
    if (!target) continue;
    target.focus({ preventScroll: true });
    const { activeElement } = target.ownerDocument;
    if (activeElement === target || target.contains(activeElement)) return true;
  }
  return false;
}

interface FocusHistory {
  readonly lastFocused: Map<string, HTMLElement>;
  lastArea: string | undefined;
}

/**
 * Moves focus to the next (1) or previous (-1) visible area. A modal or a focused popup keeps
 * focus where it is, as apps/web's controller does.
 */
function moveFocus(doc: Document, history: FocusHistory, direction: 1 | -1): boolean {
  const active = doc.activeElement;
  const boundaries = Array.from(doc.querySelectorAll<HTMLElement>(FOCUS_BOUNDARY_SELECTOR));
  if (
    boundaries.some(
      (boundary) =>
        (boundary.matches('[aria-modal="true"]') || boundary.contains(active)) &&
        isVisible(boundary),
    )
  )
    return false;
  const order = (area: HTMLElement) => Number(area.dataset.workspaceOrder);
  // Nested areas, like a side chat's in the panel, take their outer area's place in the cycle.
  const place = (area: HTMLElement): number => {
    const outer = area.parentElement?.closest<HTMLElement>(AREA_SELECTOR);
    return outer ? place(outer) : order(area);
  };
  const areas = Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR))
    .filter(isVisible)
    .sort((left, right) => place(left) - place(right) || order(left) - order(right));
  if (areas.length === 0) return false;
  const activeArea = active?.closest<HTMLElement>(AREA_SELECTOR) ?? null;
  const activeIndex = activeArea === null ? -1 : areas.indexOf(activeArea);
  const current =
    activeIndex === -1
      ? areas.findIndex((area) => area.dataset.workspaceArea === history.lastArea)
      : activeIndex;
  const index =
    current === -1
      ? direction === 1
        ? 0
        : areas.length - 1
      : (current + direction + areas.length) % areas.length;
  return focusArea(areas[index]!, history.lastFocused);
}

function focusNamedArea(
  doc: Document,
  history: FocusHistory,
  name: string,
  keepScroll: boolean,
): boolean {
  const areas = Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR)).filter(isVisible);
  // The thread wraps the composer's own area in one of the same name, so the inner one is meant.
  const named = (areaName: string) => {
    const matching = areas.filter((element) => element.dataset.workspaceArea === areaName);
    return matching.find(
      (outer) => !matching.some((inner) => inner !== outer && outer.contains(inner)),
    );
  };
  const area =
    name === "content"
      ? (named("composer") ??
        areas.find(
          (element) => element.dataset.workspaceArea === "pull-requests" || element.matches("main"),
        ) ??
        named("conversation") ??
        named("panel"))
      : named(name);
  return area !== undefined && focusArea(area, history.lastFocused, keepScroll);
}

/**
 * apps/web's focus recovery: focus that drops to the body because its element was hidden,
 * disabled or removed returns to a remounted control, a neighbour in its list, else its area, or
 * the composer for a finished timeline prompt. A side chat reuses the main chat's area names and
 * control labels, so recovery stays inside the chat that lost focus.
 */
function recoverFocus(doc: Document, history: FocusHistory, event: FocusEvent): void {
  const lost = event.target;
  if (!isHTMLElementOfAnyWindow(lost) || event.relatedTarget) return;
  const dialog = lost.closest<HTMLElement>(DIALOG_SELECTOR);
  const area = lost.closest<HTMLElement>(AREA_SELECTOR);
  const areaName = area?.dataset.workspaceArea;
  const recoveryArea = areaName === "conversation" ? "composer" : areaName;
  const pane = lost.closest(SIDE_CHAT_PANE_SELECTOR);
  const inSameChat = (element: Element) => element.closest(SIDE_CHAT_PANE_SELECTOR) === pane;
  const label = lost.getAttribute("aria-label");
  // Removal fires focusout while the row is still laid out, so its list and place are known.
  const list = scrollingAncestors(lost)[0];
  const lostTop = lost.getBoundingClientRect().top;
  requestAnimationFrame(() => {
    if (
      doc.activeElement !== doc.body ||
      !doc.hasFocus() ||
      (isVisible(lost) && !lost.matches(":disabled"))
    )
      return;
    const remounted = Array.from(doc.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
      (element) =>
        inSameChat(element) &&
        element.tagName === lost.tagName &&
        ((lost.id !== "" && element.id === lost.id) ||
          (label !== null && element.getAttribute("aria-label") === label)) &&
        isVisible(element) &&
        !element.matches(":disabled"),
    );
    const distance = (element: HTMLElement) =>
      Math.abs(element.getBoundingClientRect().top - lostTop);
    const neighbour =
      !lost.isConnected && list?.isConnected && recoveryArea === areaName
        ? Array.from(list.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
            .filter(
              (element) => element.tabIndex >= 0 && isVisible(element) && isInScrollView(element),
            )
            .reduce<HTMLElement | undefined>(
              (best, element) => (!best || distance(element) < distance(best) ? element : best),
              undefined,
            )
        : undefined;
    const paneArea =
      pane === null
        ? undefined
        : (Array.from(pane.querySelectorAll<HTMLElement>(AREA_SELECTOR)).find(
            (element) => element.dataset.workspaceArea === recoveryArea && isVisible(element),
          ) ?? (area && pane.contains(area) && isVisible(area) ? area : undefined));
    if (remounted) remounted.focus({ preventScroll: true });
    else if (neighbour) neighbour.focus({ preventScroll: true });
    // A side chat whose chat went away keeps focus, or the rest of a sentence would go to the main
    // composer.
    else if (
      isHTMLElementOfAnyWindow(pane) &&
      !paneArea &&
      pane.isConnected &&
      pane.hasAttribute("tabindex")
    )
      pane.focus({ preventScroll: true });
    else if (
      recoveryArea === undefined ||
      !(paneArea
        ? focusArea(paneArea, history.lastFocused, true)
        : focusNamedArea(doc, history, recoveryArea, true))
    ) {
      if (dialog && isVisible(dialog)) dialog.focus({ preventScroll: true });
      // A dialog without a tabindex cannot take focus.
      if (doc.activeElement !== dialog) focusNamedArea(doc, history, "content", false);
    }
  });
}

/**
 * F6 focus movement. While provided it remembers the last focused element of each area, so a
 * move returns to it.
 */
/** Where focus sits, as keybinding `when` clauses read it (apps/web's readFocusContext). */
export interface FocusContext {
  readonly terminalFocus: boolean;
  readonly previewFocus: boolean;
  /** A field recording a keybinding, which global shortcuts must leave alone. */
  readonly keybindingCapture: boolean;
}

export const NO_FOCUS_CONTEXT: FocusContext = {
  terminalFocus: false,
  previewFocus: false,
  keybindingCapture: false,
};

/** The file dialog over the chat, where focus counts as preview focus. */
export const FILE_PREVIEW_DIALOG_ID = "file-preview-dialog";
/** The composer's staged-file preview, which counts as preview focus too. */
export const COMPOSER_FILE_PREVIEW_DIALOG_ID = "composer-file-preview-dialog";

const inDialogOf = (active: Element, id: string) =>
  active.ownerDocument
    .getElementById(id)
    ?.closest('[data-slot="dialog-popup"]')
    ?.contains(active) === true;

const focusContextOf = (active: Element | null): FocusContext =>
  active === null
    ? NO_FOCUS_CONTEXT
    : {
        terminalFocus: active.closest("[data-terminal-owner]") !== null,
        // apps/web's isPreviewFocused: keys pressed in the file dialog are not for the chat behind
        // it. Only focus inside it counts: this is read on focus changes, and none follows its close.
        previewFocus:
          active.closest("[data-preview-tab]") !== null ||
          inDialogOf(active, FILE_PREVIEW_DIALOG_ID) ||
          inDialogOf(active, COMPOSER_FILE_PREVIEW_DIALOG_ID),
        keybindingCapture: active.closest("[data-keybinding-capture]") !== null,
      };

/**
 * Where focus sits now, read from the document at key time as apps/web's readFocusContext does:
 * the context `WorkspaceFocus` reports reaches the model a step after focus moves. `fallback`
 * stands in on a host without a DOM.
 */
export const currentFocusContext = (fallback: FocusContext): FocusContext =>
  typeof document === "undefined" ? fallback : focusContextOf(document.activeElement);

const sameFocusContext = (a: FocusContext, b: FocusContext) =>
  a.terminalFocus === b.terminalFocus &&
  a.previewFocus === b.previewFocus &&
  a.keybindingCapture === b.keybindingCapture;

export class WorkspaceFocus extends Context.Service<
  WorkspaceFocus,
  {
    readonly move: (direction: 1 | -1) => Effect.Effect<boolean>;
    /**
     * apps/web's closePreviewPanel: when the desktop page of the closing panel's tab `tabId` holds
     * focus, the content (the composer) takes it once the close lays out. The page stays mounted
     * and focused while parked, so focus recovery never sees it go.
     */
    readonly leavePreviewTab: (tabId: string) => Effect.Effect<void>;
    /** The focus context now, then each change of it. */
    readonly context: Stream.Stream<FocusContext>;
  }
>()("@t3tools/web-effect/components/app/workspaceFocus") {
  static readonly layer = Layer.effect(
    WorkspaceFocus,
    Effect.gen(function* () {
      if (typeof document === "undefined")
        return WorkspaceFocus.of({
          // oxlint-disable-next-line eslint/require-yield -- an Effect.fn with nothing to yield keeps WorkspaceFocus.move traced like the live one
          move: Effect.fn("WorkspaceFocus.move")(function* () {
            return false;
          }),
          leavePreviewTab: Effect.fn("WorkspaceFocus.leavePreviewTab")(function* (
            _tabId: string,
          ) {}),
          context: Stream.make(NO_FOCUS_CONTEXT),
        });
      const doc = document;
      const history: FocusHistory = { lastFocused: new Map(), lastArea: undefined };
      // apps/web's controller per window: this page's, and each thread pop-out's, which this page
      // draws into, so its focus is lost and recovered there.
      const watchFocus = (target: Document, targetHistory: FocusHistory) => {
        const onFocusIn = (event: FocusEvent) => {
          // A pop-out's markup parsed from HTML is made by the pop-out's window.
          if (!isHTMLElementOfAnyWindow(event.target)) return;
          const name = event.target.closest<HTMLElement>(AREA_SELECTOR)?.dataset.workspaceArea;
          if (name === undefined) return;
          targetHistory.lastArea = name;
          targetHistory.lastFocused.set(name, event.target);
        };
        const onFocusOut = (event: FocusEvent) => recoverFocus(target, targetHistory, event);
        target.addEventListener("focusin", onFocusIn);
        target.addEventListener("focusout", onFocusOut);
        return () => {
          target.removeEventListener("focusin", onFocusIn);
          target.removeEventListener("focusout", onFocusOut);
        };
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const stopMain = watchFocus(doc, history);
          const popouts = new Map<Window, () => void>();
          const syncPopouts = () => {
            const open = openPopoutWindows();
            for (const [popout, stop] of popouts) {
              if (open.includes(popout)) continue;
              stop();
              popouts.delete(popout);
            }
            for (const popout of open) {
              if (popouts.has(popout)) continue;
              popouts.set(
                popout,
                watchFocus(popout.document, { lastFocused: new Map(), lastArea: undefined }),
              );
            }
          };
          syncPopouts();
          const stopPopouts = onPopoutWindowsChange(syncPopouts);
          return () => {
            stopPopouts();
            for (const stop of popouts.values()) stop();
            stopMain();
          };
        }),
        (stop) => Effect.sync(stop),
      );
      const context = Stream.callback<FocusContext>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const emit = () => Queue.offerUnsafe(queue, focusContextOf(doc.activeElement));
            emit();
            // focusout fires before focus lands; the next focusin reports where it went.
            doc.addEventListener("focusin", emit);
            doc.addEventListener("focusout", emit);
            return emit;
          }),
          (emit) =>
            Effect.sync(() => {
              doc.removeEventListener("focusin", emit);
              doc.removeEventListener("focusout", emit);
            }),
        ),
      ).pipe(Stream.changesWith(sameFocusContext));
      return WorkspaceFocus.of({
        // oxlint-disable-next-line eslint/require-yield -- an Effect.fn with nothing to yield keeps WorkspaceFocus.move traced like the live one
        move: Effect.fn("WorkspaceFocus.move")(function* (direction: 1 | -1) {
          return moveFocus(doc, history, direction);
        }),
        // oxlint-disable-next-line eslint/require-yield -- an Effect.fn with nothing to yield keeps WorkspaceFocus.leavePreviewTab traced
        leavePreviewTab: Effect.fn("WorkspaceFocus.leavePreviewTab")(function* (tabId: string) {
          if (doc.activeElement?.getAttribute("data-preview-server-tab") !== tabId) return;
          requestAnimationFrame(() => focusNamedArea(doc, history, "content", false));
        }),
        context,
      });
    }),
  );
}
