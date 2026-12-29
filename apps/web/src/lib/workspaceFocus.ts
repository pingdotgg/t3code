import type { AnyRouter } from "@tanstack/react-router";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { dismissContextMenu } from "../contextMenuFallback";
import { useRightPanelStore } from "../rightPanelStore";
import { threadPopoutWindow } from "../threadPopoutStore";
import {
  isElementOfAnyWindow,
  isHTMLElementOfAnyWindow,
  isShadowRootOfAnyWindow,
} from "./ownerWindow";

const AREA_SELECTOR = "[data-workspace-area]";
// Excludes non-modal notifications and non-dialog popups; recovery focuses only open dialogs.
const DIALOG_SELECTOR =
  '[role="dialog"]:not([aria-modal="false"]), [role="alertdialog"]:not([aria-modal="false"]), [aria-modal="true"], dialog[open]';
const FOCUS_BOUNDARY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-slot$="-popup"]:not([data-slot="tooltip-popup"]):not([role="tooltip"])';
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]';

/** Props that make an element one stop in the F6 cycle; `order` sets its place in the cycle. */
export function workspaceAreaProps(name: string, order: number, label?: string) {
  return {
    "data-workspace-area": name,
    "data-workspace-order": order,
    ...(label ? { "aria-label": label, role: "region" } : {}),
    tabIndex: -1,
  } as const;
}

export interface WorkspaceFocusTarget {
  area: string;
  selector?: string;
  restore?: boolean;
}

function workspaceArea(element: Element): HTMLElement | null {
  const area = element.closest<HTMLElement>(AREA_SELECTOR);
  if (area) return area;
  const root = element.getRootNode();
  return isShadowRootOfAnyWindow(root) ? workspaceArea(root.host) : null;
}

function computedStyleOf(element: HTMLElement): CSSStyleDeclaration | null {
  const view = element.ownerDocument.defaultView;
  return view && !view.closed ? view.getComputedStyle(element) : null;
}

function isWorkspaceElementVisible(element: HTMLElement): boolean {
  if (
    !element.isConnected ||
    element.closest(
      '[hidden], [inert], [data-closed], [aria-hidden="true"], [data-chat-column-maximized-away="true"], [data-slot="sidebar"][data-state="collapsed"], [data-workspace-unavailable="true"]',
    )
  )
    return false;
  const style = computedStyleOf(element);
  if (!style || style.display === "none" || style.visibility === "hidden") return false;
  const root = element.getRootNode();
  if (
    isShadowRootOfAnyWindow(root) &&
    isHTMLElementOfAnyWindow(root.host) &&
    !isWorkspaceElementVisible(root.host)
  )
    return false;
  return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
}

function scrollingAncestors(target: HTMLElement) {
  const scrollers: HTMLElement[] = [];
  for (let element = target.parentElement; element; element = element.parentElement) {
    const style = computedStyleOf(element);
    if (!style) break;
    const { overflowY } = style;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      element.scrollHeight > element.clientHeight
    )
      scrollers.push(element);
  }
  return scrollers;
}

function isInScrollView(target: HTMLElement) {
  const rect = target.getBoundingClientRect();
  return scrollingAncestors(target).every((scroller) => {
    const box = scroller.getBoundingClientRect();
    return rect.bottom > box.top && rect.top < box.bottom;
  });
}

/**
 * Whether focus can go back to an element without surprising the user: it is still in a
 * visible workspace area (a closing drawer drops its area) and in view, so no list scrolls.
 */
export function canReturnFocusTo(element: HTMLElement) {
  return (
    workspaceArea(element) !== null && isWorkspaceElementVisible(element) && isInScrollView(element)
  );
}

/**
 * Brings a restored control into view, innermost scrolling list first.
 * scrollIntoView would also scroll overflow-hidden layout containers out of place.
 */
function revealInScrollers(target: HTMLElement) {
  for (const scroller of scrollingAncestors(target)) {
    const box = scroller.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    if (rect.top < box.top) scroller.scrollTop -= box.top - rect.top;
    else if (rect.bottom > box.bottom) scroller.scrollTop += rect.bottom - box.bottom;
  }
}

/** Keeps area focus local, like VS Code's layout service focusPart/visible-neighbour actions. */
export function createWorkspaceFocusController(doc: Document) {
  const view = doc.defaultView ?? window;
  let disposed = false;
  let recoveryFrame: number | undefined;
  const cancelRecoveryFrame = () => {
    if (recoveryFrame === undefined) return;
    view.cancelAnimationFrame(recoveryFrame);
    recoveryFrame = undefined;
  };
  const scheduleRecovery = (callback: () => void) => {
    if (disposed || view.closed) return;
    cancelRecoveryFrame();
    recoveryFrame = view.requestAnimationFrame(() => {
      recoveryFrame = undefined;
      if (!disposed) callback();
    });
  };
  const lastFocused = new Map<string, HTMLElement>();
  let lastArea: string | undefined;
  // An area that took focus itself from the keyboard, or the non-tabbable default (the
  // conversation's scroller) standing in for it. Chromium's :focus-visible also matches a
  // clicked area after any later key press, so the ring and window return read this mark.
  let keyboardArea: HTMLElement | undefined;
  let previousTarget: EventTarget | null = null;
  const unmarkKeyboardArea = () => {
    keyboardArea?.removeAttribute("data-workspace-keyboard-focus");
    keyboardArea = undefined;
  };
  const standsInFor = (element: HTMLElement, area: HTMLElement) =>
    element === area ||
    (element.tabIndex < 0 && element.hasAttribute("data-workspace-focus-default"));
  const markKeyboardArea = (target: HTMLElement) => {
    if (!target.matches(":focus-visible")) return;
    keyboardArea = target;
    target.setAttribute("data-workspace-keyboard-focus", "");
  };
  let busyRecovery: MutationObserver | undefined;
  const cancelBusyRecovery = () => {
    busyRecovery?.disconnect();
    busyRecovery = undefined;
  };
  const remember = (event: FocusEvent) => {
    cancelBusyRecovery();
    cancelRecoveryFrame();
    if (event.target !== keyboardArea) unmarkKeyboardArea();
    // Window activation refocuses the same element; only focus arriving from elsewhere counts.
    const arrived = event.target !== previousTarget;
    previousTarget = event.target;
    if (!isHTMLElementOfAnyWindow(event.target)) return;
    const area = workspaceArea(event.target);
    if (!area?.dataset.workspaceArea) return;
    if (arrived && standsInFor(event.target, area)) markKeyboardArea(event.target);
    lastArea = area.dataset.workspaceArea;
    const key = area.dataset.workspaceFocusKey ?? lastArea;
    lastFocused.delete(key);
    // Custom file trees retarget focusin to their nonfocusable shadow host.
    const target = event.composedPath().find(isHTMLElementOfAnyWindow);
    lastFocused.set(key, target ?? event.target);
    // Surface history must not retain an unbounded number of detached panel trees.
    if (lastFocused.size > 64) lastFocused.delete(lastFocused.keys().next().value!);
  };
  doc.addEventListener("focusin", remember);

  const focusArea = (area: HTMLElement, restore = true, nested = true, keepScroll = false) => {
    const key = area.dataset.workspaceFocusKey ?? area.dataset.workspaceArea!;
    const previous = restore ? lastFocused.get(key) : undefined;
    // Recovering from a removed row lands on a control already in view instead of
    // scrolling the list back to its first one.
    const usable = (element: HTMLElement) =>
      isWorkspaceElementVisible(element) &&
      !element.matches(":disabled") &&
      (!keepScroll || element === area || isInScrollView(element));
    const belongs = (element: HTMLElement) => workspaceArea(element) === area && usable(element);
    // A side chat's message input sits in its own area inside the panel. Opening the
    // panel focuses it, but F6 visits that area on its own, so it moves past it here.
    // A nested timeline stands in only for its own area, never ahead of that input.
    const preferred = Array.from(
      area.querySelectorAll<HTMLElement>(
        '[data-workspace-focus-default], [data-sidebar-row][aria-current="page"], [data-settings-section][aria-current="page"], .xterm-helper-textarea, [contenteditable="true"]',
      ),
    ).find((element) =>
      nested && !standsInFor(element, area) ? usable(element) : belongs(element),
    );
    const fallback = Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
      (element) => element.tabIndex >= 0 && belongs(element),
    );
    // Panel surfaces may unmount when hidden. Recover the same named control when
    // it mounts again, without sharing focus history between different surface tabs.
    const restored =
      previous && !previous.isConnected
        ? Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
            (element) =>
              belongs(element) &&
              element.tagName === previous.tagName &&
              ((previous.id && element.id === previous.id) ||
                (previous.getAttribute("aria-label") &&
                  element.getAttribute("aria-label") === previous.getAttribute("aria-label")) ||
                (previous.matches("button") &&
                  previous.textContent?.trim() &&
                  element.textContent === previous.textContent)),
          )
        : undefined;
    const surface = area.querySelector<HTMLElement>("[data-right-panel-surface-content]");
    const surfaceControl = surface
      ? Array.from(surface.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
          (element) => belongs(element) && element.tabIndex >= 0,
        )
      : undefined;
    // Moving the timeline to an old control would also stop it following a running turn,
    // so the conversation reuses a control only while it is still in view. A remembered
    // area is only the fallback it was then, so controls mounted since take precedence.
    const isConversation = area.dataset.workspaceArea === "conversation";
    const targets = new Set([
      previous &&
      previous !== area &&
      belongs(previous) &&
      (!isConversation || isInScrollView(previous))
        ? previous
        : undefined,
      isConversation ? undefined : restored,
      preferred,
      surfaceControl,
      isConversation ? undefined : fallback,
      area,
    ]);
    for (const target of targets) {
      if (!target) continue;
      target.focus({ preventScroll: true });
      const root = target.getRootNode();
      const active = isShadowRootOfAnyWindow(root) ? root.activeElement : doc.activeElement;
      if (active === target || (active && target.contains(active))) {
        if (target !== area && !isConversation && !keepScroll) revealInScrollers(target);
        // Focusing the already focused area fires no focusin, as when F6 has nowhere else to go.
        if (standsInFor(target, area)) markKeyboardArea(target);
        return true;
      }
    }
    return false;
  };
  const focus = (name: string, restore = true, selector?: string, keepScroll = false) => {
    const areas = Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR)).filter(
      isWorkspaceElementVisible,
    );
    const area =
      name === "content"
        ? (areas.find((element) => element.dataset.workspaceArea === "composer") ??
          areas.find(
            (element) =>
              element.dataset.workspaceArea === "pull-requests" || element.matches("main"),
          ) ??
          areas.find((element) => element.dataset.workspaceArea === "conversation") ??
          areas.find((element) => element.dataset.workspaceArea === "panel"))
        : areas.find((element) => element.dataset.workspaceArea === name);
    if (!area) return false;
    const surface = area.querySelector("[data-right-panel-surface-content]");
    // File panels sit in a wrapper, and one holding a kept document stays mounted, inert,
    // behind the selected tab. Only the selected tab's own nodes count as its content.
    const content = surface
      ? Array.from(surface.childNodes).flatMap((node) =>
          isElementOfAnyWindow(node) && node.hasAttribute("data-right-panel-kept-surface")
            ? node.hasAttribute("inert")
              ? []
              : Array.from(node.childNodes)
            : [node],
        )
      : null;
    // A lazy surface's Suspense fallback is empty. Wait for its content instead
    // of claiming focus on the tab strip before the useful controls mount.
    if (content?.length === 0) return false;
    if (!selector && content?.some((node) => node.contains(doc.activeElement))) return true;
    if (selector) {
      const target = area.querySelector<HTMLElement>(selector);
      if (!target || !isWorkspaceElementVisible(target)) return false;
      target.focus({ preventScroll: true });
      return doc.activeElement === target;
    }
    return focusArea(area, restore, true, keepScroll);
  };
  const move = (direction: 1 | -1, fromArea?: string, closingPalette = false) => {
    // HTML context menus close on blur, unlike modal dialogs and Base UI popups.
    dismissContextMenu(false);
    // A palette closes before running its command. Other popups keep their focus boundary.
    // Inline listboxes (such as Settings search) belong to their workspace area, while
    // portalled listboxes and menus can also supply a boundary without a popup data-slot.
    const activePopup = doc.activeElement?.closest<HTMLElement>('[role="menu"], [role="listbox"]');
    // Settings opens as a route modal with its own areas; navigation stays inside it.
    const appModal = Array.from(doc.querySelectorAll<HTMLElement>("[data-app-modal]")).find(
      isWorkspaceElementVisible,
    );
    const boundaries = Array.from(
      doc.querySelectorAll<HTMLElement>(FOCUS_BOUNDARY_SELECTOR),
    ).filter((boundary) => boundary !== appModal);
    if (activePopup && !activePopup.closest(AREA_SELECTOR)) boundaries.push(activePopup);
    // A modal keeps focus wherever it is; any other popup only while it holds focus,
    // so hover popups and notifications never swallow the key.
    if (
      boundaries.some(
        (boundary) =>
          !(closingPalette && boundary.closest("[data-command-palette]")) &&
          (boundary.matches('[aria-modal="true"]') || boundary.contains(doc.activeElement)) &&
          isWorkspaceElementVisible(boundary),
      )
    )
      return false;
    const order = (area: HTMLElement) => Number(area.dataset.workspaceOrder);
    // Nested areas, like a side chat's in the panel, take their outer area's place in the cycle.
    const place = (area: HTMLElement): number => {
      const outer = area.parentElement?.closest<HTMLElement>(AREA_SELECTOR);
      return outer ? place(outer) : order(area);
    };
    const areas = Array.from((appModal ?? doc).querySelectorAll<HTMLElement>(AREA_SELECTOR))
      .filter(isWorkspaceElementVisible)
      .sort((left, right) => place(left) - place(right) || order(left) - order(right));
    if (areas.length === 0) return false;
    const activeArea = doc.activeElement?.closest<HTMLElement>(AREA_SELECTOR);
    const currentId = fromArea ?? activeArea?.dataset.workspaceArea ?? lastArea;
    // A side chat nests areas with the main chat's names, so prefer the focused element.
    const activeIndex = fromArea || !activeArea ? -1 : areas.indexOf(activeArea);
    const current =
      activeIndex === -1
        ? areas.findIndex((area) => area.dataset.workspaceArea === currentId)
        : activeIndex;
    const index =
      current === -1
        ? direction === 1
          ? 0
          : areas.length - 1
        : (current + direction + areas.length) % areas.length;
    const area = areas[index]!;
    return focusArea(area, true, false);
  };

  // Focus that drops to the body because its element was hidden, made inert, disabled, or removed
  // returns to a remounted control, else its area, or the composer for a finished timeline prompt.
  const recover = (event: FocusEvent) => {
    const lost = event.target;
    if (!isHTMLElementOfAnyWindow(lost) || event.relatedTarget) return;
    const dialog = lost.closest<HTMLElement>(DIALOG_SELECTOR);
    const area = workspaceArea(lost);
    const areaName = area?.dataset.workspaceArea;
    const recoveryArea = areaName === "conversation" ? "composer" : areaName;
    // A side chat reuses the main chat's area names and control labels, so focus stays in its chat.
    const pane = lost.closest("[data-side-chat-pane]");
    const inSameChat = (element: Element) => element.closest("[data-side-chat-pane]") === pane;
    const label = lost.getAttribute("aria-label");
    // Removal fires focusout while the row is still laid out, so its list and place are known.
    const list = scrollingAncestors(lost)[0];
    const lostTop = lost.getBoundingClientRect().top;
    const busy = lost.closest<HTMLElement>('[inert][aria-busy="true"]');
    const attempt = () => {
      if (disposed) return;
      // A requested area is still loading. Focus parked elsewhere would read as the user's
      // choice, so recovery waits for the request to give up.
      if (pending) {
        deferredRecovery = attempt;
        return;
      }
      if (
        doc.activeElement !== doc.body ||
        !doc.hasFocus() ||
        // Scrolling swaps these out; focusing elsewhere would pull a screen reader's cursor along.
        lost.closest("[inert][data-workspace-scroll-swap]")
      )
        return;
      if (isWorkspaceElementVisible(lost) && !lost.matches(":disabled")) {
        if (busy) lost.focus({ preventScroll: true });
        return;
      }
      const remounted = Array.from(doc.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
        (element) =>
          inSameChat(element) &&
          element.tagName === lost.tagName &&
          ((lost.id && element.id === lost.id) ||
            (label && element.getAttribute("aria-label") === label)) &&
          isWorkspaceElementVisible(element) &&
          !element.matches(":disabled"),
      );
      const distance = (element: HTMLElement) =>
        Math.abs(element.getBoundingClientRect().top - lostTop);
      const neighbour =
        !lost.isConnected && list?.isConnected && recoveryArea === areaName
          ? Array.from(list.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
              .filter(
                (element) =>
                  element.tabIndex >= 0 &&
                  isWorkspaceElementVisible(element) &&
                  isInScrollView(element),
              )
              .reduce<HTMLElement | undefined>(
                (best, element) => (!best || distance(element) < distance(best) ? element : best),
                undefined,
              )
          : undefined;
      const paneArea = pane
        ? (Array.from(pane.querySelectorAll<HTMLElement>(AREA_SELECTOR)).find(
            (element) =>
              element.dataset.workspaceArea === recoveryArea && isWorkspaceElementVisible(element),
          ) ?? (area && pane.contains(area) && isWorkspaceElementVisible(area) ? area : undefined))
        : undefined;
      if (remounted) remounted.focus({ preventScroll: true });
      else if (neighbour) neighbour.focus({ preventScroll: true });
      else if (
        !recoveryArea ||
        !(paneArea
          ? focusArea(paneArea, true, true, true)
          : focus(recoveryArea, true, undefined, true))
      ) {
        if (dialog && isWorkspaceElementVisible(dialog)) dialog.focus({ preventScroll: true });
        // A dialog without a tabindex cannot take focus.
        if (doc.activeElement !== dialog) focus("content");
      }
    };
    cancelBusyRecovery();
    cancelRecoveryFrame();
    if (!busy) {
      scheduleRecovery(attempt);
      return;
    }
    if (disposed || view.closed) return;

    // Saving a queued edit makes the editor inert. Wait for the save or unmount
    // instead of focusing the wrapper and flashing its keyboard outline.
    busyRecovery = new MutationObserver(() => {
      if (busy.isConnected && busy.inert) return;
      cancelBusyRecovery();
      attempt();
    });
    busyRecovery.observe(busy, { attributes: true, attributeFilter: ["inert"] });
    busyRecovery.observe(doc.body, { childList: true, subtree: true });
  };
  doc.addEventListener("focusout", recover);

  // A request names a destination React has not committed yet, so it retries as the
  // DOM changes. User input cancels it, and it gives up after two seconds.
  let pending: WorkspaceFocusTarget | undefined;
  let frame: number | undefined;
  let deadline: number | undefined;
  let cancelOnInput = false;
  let deferredRecovery: (() => void) | undefined;
  const observer = new MutationObserver(() => schedule());
  const cancelRequest = () => {
    pending = undefined;
    deferredRecovery = undefined;
    cancelOnInput = false;
    observer.disconnect();
    if (frame !== undefined) {
      view.cancelAnimationFrame(frame);
      frame = undefined;
    }
    if (deadline !== undefined) {
      view.clearTimeout(deadline);
      deadline = undefined;
    }
  };
  const schedule = () => {
    if (disposed || view.closed) return;
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    frame = view.requestAnimationFrame(() => {
      frame = undefined;
      if (!disposed && pending && focus(pending.area, pending.restore, pending.selector))
        cancelRequest();
    });
  };
  const request = (target: WorkspaceFocusTarget) => {
    if (disposed || view.closed) return;
    const recovery = deferredRecovery;
    cancelRequest();
    deferredRecovery = recovery;
    pending = target;
    // The key or click that made the request may still be propagating.
    queueMicrotask(() => {
      if (!disposed && pending === target) cancelOnInput = true;
    });
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["inert", "aria-hidden", "data-workspace-unavailable"],
    });
    deadline = view.setTimeout(() => {
      deadline = undefined;
      if (disposed) return;
      const recovery = deferredRecovery;
      cancelRequest();
      recovery?.();
    }, 2000);
    schedule();
  };
  const onUserInput = () => {
    cancelBusyRecovery();
    if (!cancelOnInput) return;
    const recovery = deferredRecovery;
    cancelRequest();
    // The key or click may move focus itself, and recovery must not get ahead of it.
    if (recovery) scheduleRecovery(recovery);
  };
  const onPointerDown = () => {
    unmarkKeyboardArea();
    onUserInput();
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("keydown", onUserInput, true);

  return {
    move: (direction: 1 | -1, fromArea?: string, closingPalette = false) => {
      cancelRequest();
      return move(direction, fromArea, closingPalette);
    },
    focus,
    request,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cancelBusyRecovery();
      cancelRecoveryFrame();
      cancelRequest();
      unmarkKeyboardArea();
      doc.removeEventListener("focusin", remember);
      doc.removeEventListener("focusout", recover);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onUserInput, true);
    },
  };
}

// One for each window that shows a workspace: this page's, and each thread pop-out's. A caller
// names its document; without one, the request is for this page.
const controllers = new Map<Document, ReturnType<typeof createWorkspaceFocusController>>();
const controllerOf = (doc: Document | undefined = globalThis.document) => controllers.get(doc);
let focusRequestVersion = 0;
export const getWorkspaceFocusRequestVersion = () => focusRequestVersion;

/**
 * Starts workspace focus for the app: F6 area moves, focus requests, focus-loss recovery,
 * focus into a panel the user opens, and focus into the Pull Requests page on entry.
 */
export function startWorkspaceFocus(router: AnyRouter): () => void {
  const stopController = startWorkspaceFocusIn(document);
  const stopPanels = useRightPanelStore.subscribe((state, previous) => {
    if (state.userActionRevisionByThreadKey === previous.userActionRevisionByThreadKey) return;
    for (const [threadKey, revision] of Object.entries(state.userActionRevisionByThreadKey)) {
      if (previous.userActionRevisionByThreadKey[threadKey] === revision) continue;
      const next = state.byThreadKey[threadKey];
      const before = previous.byThreadKey[threadKey];
      if (next?.isOpen && (!before?.isOpen || next.activeSurfaceId !== before.activeSurfaceId)) {
        // The panel of a thread in its own window is in that window.
        const threadRef = parseScopedThreadKey(threadKey);
        const view = threadRef ? threadPopoutWindow(threadRef) : undefined;
        requestWorkspaceFocus({ area: "panel" }, view?.document);
      }
    }
  });
  const stopRoute = router.subscribe("onResolved", ({ fromLocation, toLocation }) => {
    if (toLocation.pathname === "/pull-requests" && fromLocation?.pathname !== "/pull-requests")
      requestWorkspaceFocus({ area: "pull-requests" });
  });
  return () => {
    stopPanels();
    stopRoute();
    stopController();
  };
}

/** Starts area focus for one window's document, such as a thread pop-out's. Returns the stop. */
export function startWorkspaceFocusIn(doc: Document): () => void {
  const active = createWorkspaceFocusController(doc);
  controllers.set(doc, active);
  return () => {
    active.dispose();
    if (controllers.get(doc) === active) controllers.delete(doc);
  };
}

/** Moves to the next or previous visible area. `fromArea` overrides the focused area. */
export function moveWorkspaceFocus(direction: 1 | -1, fromArea?: string, doc?: Document): boolean {
  return controllerOf(doc)?.move(direction, fromArea) ?? false;
}

/** Explicit user actions request focus after React has committed the destination. */
export function requestWorkspaceFocus(target: WorkspaceFocusTarget, doc?: Document) {
  focusRequestVersion++;
  controllerOf(doc)?.request(target);
}

export function requestWorkspaceContentFocus(doc?: Document) {
  // Resolve after the layout commits: closing a maximized panel makes the
  // composer available again, while hiding a sidebar may leave only the panel.
  requestWorkspaceFocus({ area: "content" }, doc);
}

let pendingPaletteDirection: 1 | -1 | undefined;
export function queueWorkspaceFocusFromPalette(direction: 1 | -1) {
  pendingPaletteDirection = direction;
}

/** Runs at the palette's normal focus restoration milestone, after its focus trap closes. */
export function restoreWorkspaceFocusFromPalette(): boolean {
  if (pendingPaletteDirection === undefined) return false;
  const direction = pendingPaletteDirection;
  pendingPaletteDirection = undefined;
  window.requestAnimationFrame(() => controllerOf()?.move(direction, undefined, true));
  return true;
}
