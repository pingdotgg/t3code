import type { AnyRouter } from "@tanstack/react-router";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { dismissContextMenu } from "../contextMenuFallback";
import { findLayoutTab, selectFocusedTab } from "../layout/layoutModel";
import { selectIntendedLayout, useLayoutStore } from "../layout/layoutStore";
import { layoutRoutePage } from "../layout/pageNavigation";
import { isWorkspaceTabPageKind } from "../layout/pageRoutes";
import { useRightPanelStore } from "../rightPanelStore";
import { threadPopoutWindow } from "../threadPopoutStore";

const AREA_SELECTOR = "[data-workspace-area]";
const PANE_SELECTOR = "[data-layout-tab-id]";
// Excludes non-modal notifications and non-dialog popups; recovery focuses only open dialogs.
const DIALOG_SELECTOR =
  '[role="dialog"]:not([aria-modal="false"]), [role="alertdialog"]:not([aria-modal="false"]), [aria-modal="true"], dialog[open]';
const FOCUS_BOUNDARY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [data-slot$="-popup"]:not([data-slot="tooltip-popup"]):not([role="tooltip"])';
const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [contenteditable="true"], [tabindex]';
// A pane's tabs sit in its page's header, inside the page's area.
const PANE_TABS_SELECTOR = "[data-layout-tab-strip-slot], [data-layout-new-tab]";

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
  surface?: { threadKey: string; surfaceId: string };
  /** The layout tab whose area takes focus, instead of the one holding focus now. */
  tab?: string;
}

function workspaceArea(element: Element): HTMLElement | null {
  const area = element.closest<HTMLElement>(AREA_SELECTOR);
  if (area) return area;
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? workspaceArea(root.host) : null;
}

function workspaceAreaKey(area: HTMLElement) {
  return JSON.stringify([
    area.closest<HTMLElement>(PANE_SELECTOR)?.dataset.layoutTabId,
    area.dataset.workspaceFocusKey ?? area.dataset.workspaceArea,
  ]);
}

function paneId(element: Element | null | undefined): string | undefined {
  return element?.closest<HTMLElement>(PANE_SELECTOR)?.dataset.layoutTabId;
}

/** The message box of the main chat a side chat area belongs to, when that chat is on screen. */
function sideChatParentComposer(area: HTMLElement, areas: HTMLElement[]) {
  if (!area.closest("[data-side-chat-pane]")) return undefined;
  const { layout } = useLayoutStore.getState();
  const tabContent = (element: HTMLElement) => {
    const id = paneId(element);
    return id === undefined
      ? undefined
      : findLayoutTab(layout, (tab) => tab.id === id)?.tab.content;
  };
  const sideChat = tabContent(area);
  if (sideChat?.kind !== "surface") return undefined;
  const parentKey = scopedThreadKey(sideChat.threadRef);
  return areas.find((candidate) => {
    if (
      candidate.dataset.workspaceArea !== "composer" ||
      candidate.closest("[data-side-chat-pane]")
    )
      return false;
    const content = tabContent(candidate);
    return (
      content?.kind === "chat" &&
      content.target.kind === "server" &&
      scopedThreadKey(content.target.threadRef) === parentKey
    );
  });
}

function claimWorkspacePane(area: HTMLElement) {
  const tabId = area.closest<HTMLElement>(PANE_SELECTOR)?.dataset.layoutTabId;
  if (tabId) useLayoutStore.getState().focusTab(tabId);
}

function isWorkspaceElementVisible(element: HTMLElement): boolean {
  if (
    !element.isConnected ||
    element.closest(
      '[hidden], [inert], [data-closed], [aria-hidden="true"], [data-chat-column-maximized-away="true"], [data-slot="sidebar"][data-state="collapsed"], [data-workspace-unavailable="true"]',
    )
  )
    return false;
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const clip = element.closest<HTMLElement>("[data-layout-clip]");
  if (clip) {
    const bounds = clip.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    if (
      rect.right <= bounds.left ||
      rect.left >= bounds.right ||
      rect.bottom <= bounds.top ||
      rect.top >= bounds.bottom
    )
      return false;
  }
  const root = element.getRootNode();
  if (
    root instanceof ShadowRoot &&
    root.host instanceof HTMLElement &&
    !isWorkspaceElementVisible(root.host)
  )
    return false;
  return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0);
}

function scrollingAncestors(target: HTMLElement) {
  const scrollers: HTMLElement[] = [];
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

let returnedSurfaceFocus: HTMLElement | null = null;

export function isReturnedSurfaceFocus() {
  return returnedSurfaceFocus !== null && document.activeElement === returnedSurfaceFocus;
}

export function holdSurfaceFocusOrigin(host: HTMLElement, initialOrigin: Element | null) {
  const doc = host.ownerDocument;
  // A pane's tab strip is portalled outside its content slot.
  const contains = (target: EventTarget | null) =>
    target instanceof Element &&
    (host.contains(target) ||
      (host.dataset.layoutTabId !== undefined &&
        target.closest<HTMLElement>("[data-layout-pane-tab]")?.dataset.layoutPaneTab ===
          host.dataset.layoutTabId));
  let origin =
    initialOrigin instanceof HTMLElement && !contains(initialOrigin) ? initialOrigin : null;
  let ownsFocus = contains(doc.activeElement);
  const remember = (event: FocusEvent) => {
    const entered = contains(event.target);
    const from = event.relatedTarget;
    if (
      entered &&
      !ownsFocus &&
      from instanceof HTMLElement &&
      !contains(from) &&
      canReturnFocusTo(from)
    ) {
      origin = from;
    }
    ownsFocus = entered;
  };
  doc.addEventListener("focusin", remember);
  return () => {
    doc.removeEventListener("focusin", remember);
    if (!ownsFocus || !origin || contains(origin) || !canReturnFocusTo(origin)) {
      return;
    }
    const tabId = paneId(origin);
    if (tabId) useLayoutStore.getState().focusTab(tabId);
    const target = origin;
    returnedSurfaceFocus = target;
    target.addEventListener(
      "blur",
      () => {
        if (returnedSurfaceFocus === target) returnedSurfaceFocus = null;
      },
      { once: true },
    );
    origin.focus({ preventScroll: true });
  };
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

/** What finds a remembered control again once its surface mounts anew. */
const describeControl = (element: HTMLElement) => ({
  tagName: element.tagName,
  id: element.id,
  label: element.getAttribute("aria-label"),
  text: element.matches("button") ? element.textContent : null,
});

/** Keeps area focus local, like VS Code's layout service focusPart/visible-neighbour actions. */
export function createWorkspaceFocusController(doc: Document) {
  // Held weakly: one remembered control would keep its closed surface's whole tree alive.
  const lastFocused = new Map<
    string,
    ReturnType<typeof describeControl> & { element: WeakRef<HTMLElement> }
  >();
  let lastArea: HTMLElement | undefined;
  let lastAreaKey: string | undefined;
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
  const remember = (event: FocusEvent) => {
    if (event.target !== keyboardArea) unmarkKeyboardArea();
    // Window activation refocuses the same element; only focus arriving from elsewhere counts.
    const arrived = event.target !== previousTarget;
    previousTarget = event.target;
    if (!(event.target instanceof HTMLElement)) return;
    const area = workspaceArea(event.target);
    if (!area?.dataset.workspaceArea) return;
    if (arrived && standsInFor(event.target, area)) markKeyboardArea(event.target);
    lastArea = area;
    const key = workspaceAreaKey(area);
    lastAreaKey = key;
    lastFocused.delete(key);
    // Custom file trees retarget focusin to their nonfocusable shadow host.
    const target = event.composedPath().find((element) => element instanceof HTMLElement);
    const control = target instanceof HTMLElement ? target : event.target;
    lastFocused.set(key, { element: new WeakRef(control), ...describeControl(control) });
    // Surface history must not retain an unbounded number of detached panel trees.
    if (lastFocused.size > 64) lastFocused.delete(lastFocused.keys().next().value!);
  };
  doc.addEventListener("focusin", remember);

  const focusArea = (area: HTMLElement, restore = true, nested = true, keepScroll = false) => {
    const key = workspaceAreaKey(area);
    const remembered = restore ? lastFocused.get(key) : undefined;
    const previous = remembered?.element.deref();
    const shape = previous ? describeControl(previous) : remembered;
    // Recovering from a removed row lands on a control already in view instead of
    // scrolling the list back to its first one, and in the page, not on its pane's tabs.
    const usable = (element: HTMLElement) =>
      isWorkspaceElementVisible(element) &&
      !element.matches(":disabled") &&
      (!keepScroll ||
        element === area ||
        (isInScrollView(element) && !element.closest(PANE_TABS_SELECTOR)));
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
    // A page's first control, never its pane's tabs: main's pages had no tabs in their area.
    const fallback = Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
      (element) =>
        element.tabIndex >= 0 && belongs(element) && !element.closest(PANE_TABS_SELECTOR),
    );
    // Panel surfaces may unmount when hidden. Recover the same named control when
    // it mounts again, without sharing focus history between different surface tabs.
    const restored =
      shape && !previous?.isConnected
        ? Array.from(area.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
            (element) =>
              belongs(element) &&
              element.tagName === shape.tagName &&
              ((shape.id && element.id === shape.id) ||
                (shape.label && element.getAttribute("aria-label") === shape.label) ||
                (shape.text?.trim() && element.textContent === shape.text)),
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
      const active = root instanceof ShadowRoot ? root.activeElement : doc.activeElement;
      if (active === target || (active && target.contains(active))) {
        claimWorkspacePane(area);
        if (target !== area && !isConversation && !keepScroll) revealInScrollers(target);
        // Focusing the already focused area fires no focusin, as when F6 has nowhere else to go.
        if (standsInFor(target, area)) markKeyboardArea(target);
        return true;
      }
    }
    return false;
  };
  const focus = (
    name: string,
    restore = true,
    selector?: string,
    preferredPane?: string,
    surfaceTarget?: WorkspaceFocusTarget["surface"],
    keepScroll = false,
  ) => {
    const areas = Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR)).filter(
      isWorkspaceElementVisible,
    );
    const findArea = (candidates: HTMLElement[]) =>
      name === "content"
        ? (candidates.find((element) => element.dataset.workspaceArea === "composer") ??
          candidates.find(
            (element) =>
              isWorkspaceTabPageKind(element.dataset.workspaceArea) || element.matches("main"),
          ) ??
          candidates.find((element) => element.dataset.workspaceArea === "conversation") ??
          candidates.find((element) => element.dataset.workspaceArea === "panel") ??
          candidates.find((element) => element.dataset.workspaceArea === "launcher"))
        : candidates.find((element) => element.dataset.workspaceArea === name);
    const currentPane =
      preferredPane ??
      paneId(doc.activeElement) ??
      doc.querySelector<HTMLElement>('[data-layout-pane-focused="true"]')?.dataset.layoutTabId;
    const surfaceTab = surfaceTarget
      ? findLayoutTab(
          useLayoutStore.getState().layout,
          (tab) =>
            tab.content.kind === "surface" &&
            scopedThreadKey(tab.content.threadRef) === surfaceTarget.threadKey &&
            tab.content.surfaceId === surfaceTarget.surfaceId,
        )?.tab.id
      : undefined;
    const localArea = findArea(areas.filter((element) => paneId(element) === currentPane));
    const area = surfaceTarget
      ? surfaceTab && findArea(areas.filter((element) => paneId(element) === surfaceTab))
      : (localArea ??
        (currentPane && (name === "content" || name === "panel" || name === "details")
          ? undefined
          : findArea(areas)));
    if (!area) return false;
    const surface = area.querySelector("[data-right-panel-surface-content]");
    // A lazy surface's Suspense fallback is empty. Wait for its content instead
    // of claiming focus on the tab strip before the useful controls mount.
    if (surface && !surface.hasChildNodes()) return false;
    if (!selector && surface?.contains(doc.activeElement)) return true;
    if (selector) {
      const target = area.querySelector<HTMLElement>(selector);
      if (!target || !isWorkspaceElementVisible(target)) return false;
      target.focus({ preventScroll: true });
      if (doc.activeElement !== target) return false;
      claimWorkspacePane(area);
      return true;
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
    const groups = new Map<HTMLElement, HTMLElement[]>();
    for (const area of (appModal ?? doc).querySelectorAll<HTMLElement>(AREA_SELECTOR)) {
      if (!isWorkspaceElementVisible(area)) continue;
      const group = area.closest<HTMLElement>(PANE_SELECTOR) ?? area;
      const areas = groups.get(group) ?? [];
      areas.push(area);
      groups.set(group, areas);
    }
    const order = (area: HTMLElement) => Number(area.dataset.workspaceOrder);
    const areas = Array.from(groups.values())
      .map((group) => group.sort((left, right) => order(left) - order(right)))
      .sort((left, right) => order(left[0]!) - order(right[0]!))
      .flat();
    if (areas.length === 0) return false;
    const activeArea = doc.activeElement ? workspaceArea(doc.activeElement) : null;
    const currentArea = fromArea
      ? (areas.find(
          (area) =>
            area.dataset.workspaceArea === fromArea &&
            area.closest('[data-layout-pane-focused="true"]'),
        ) ?? areas.find((area) => area.dataset.workspaceArea === fromArea))
      : (activeArea ?? lastArea);
    const currentKey = activeArea ? workspaceAreaKey(activeArea) : lastAreaKey;
    // A side chat nests areas with the main chat's names, so the focused area itself wins.
    const exact = currentArea ? areas.indexOf(currentArea) : -1;
    const current =
      exact === -1
        ? areas.findIndex((area) => !fromArea && workspaceAreaKey(area) === currentKey)
        : exact;
    // Shift+F6 leaves a side chat for its main chat's message box in one press, as on main.
    const parentComposer =
      direction === -1 && current !== -1
        ? sideChatParentComposer(areas[current]!, areas)
        : undefined;
    if (parentComposer && focusArea(parentComposer, true, false)) return true;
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
    if (!(lost instanceof HTMLElement) || event.relatedTarget) return;
    const lostArea = workspaceArea(lost);
    const lostAreaKey = lostArea ? workspaceAreaKey(lostArea) : undefined;
    // Focus lost inside the timeline goes back to that pane's composer, as on main.
    const toComposer = lostArea?.dataset.workspaceArea === "conversation";
    const dialog = lost.closest<HTMLElement>(DIALOG_SELECTOR);
    const tabId = lost.closest<HTMLElement>(PANE_SELECTOR)?.dataset.layoutTabId;
    const recoveryArea = toComposer ? "composer" : lostArea?.dataset.workspaceArea;
    // A side chat reuses the main chat's area names and control labels, so focus stays in its chat.
    const pane = lost.closest("[data-side-chat-pane]");
    const inSameChat = (element: Element) => element.closest("[data-side-chat-pane]") === pane;
    const label = lost.getAttribute("aria-label");
    // Removal fires focusout while the row is still laid out, so its list and place are known.
    const list = scrollingAncestors(lost)[0];
    const lostTop = lost.getBoundingClientRect().top;
    requestAnimationFrame(() => {
      if (
        doc.activeElement !== doc.body ||
        !doc.hasFocus() ||
        // Scrolling swaps these out; focusing elsewhere would pull a screen reader's cursor along.
        lost.closest("[inert][data-workspace-scroll-swap]") ||
        (isWorkspaceElementVisible(lost) && !lost.matches(":disabled"))
      )
        return;
      const layout = selectIntendedLayout();
      if (
        tabId &&
        findLayoutTab(layout, (tab) => tab.id === tabId) &&
        selectFocusedTab(layout)?.id !== tabId
      )
        return;
      const remounted = Array.from(doc.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).find(
        (element) =>
          element.closest<HTMLElement>(PANE_SELECTOR)?.dataset.layoutTabId === tabId &&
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
        !lost.isConnected && list?.isConnected && !toComposer
          ? Array.from(list.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
              .filter(
                (element) =>
                  inSameChat(element) &&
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
          ) ??
          (lostArea && pane.contains(lostArea) && isWorkspaceElementVisible(lostArea)
            ? lostArea
            : undefined))
        : undefined;
      if (remounted) remounted.focus({ preventScroll: true });
      else if (paneArea) {
        if (!focusArea(paneArea, true, true, true)) focus("content");
      } else if (toComposer) {
        if (!focus("composer", true, undefined, tabId)) focus("content");
      } else if (neighbour) neighbour.focus({ preventScroll: true });
      else {
        const area = lostAreaKey
          ? Array.from(doc.querySelectorAll<HTMLElement>(AREA_SELECTOR)).find(
              (candidate) =>
                inSameChat(candidate) &&
                workspaceAreaKey(candidate) === lostAreaKey &&
                isWorkspaceElementVisible(candidate),
            )
          : undefined;
        // A page that hides its focus default, as a narrow list behind the detail it shows,
        // focuses it again itself and reads its keys on the body until then.
        const defaults = area
          ? Array.from(area.querySelectorAll<HTMLElement>("[data-workspace-focus-default]"))
          : [];
        if (
          defaults.length > 0 &&
          defaults.every((element) => element.closest("[hidden]") !== null)
        )
          return;
        if (!area || !focusArea(area, true, true, true)) {
          if (dialog && isWorkspaceElementVisible(dialog)) dialog.focus({ preventScroll: true });
          // A dialog without a tabindex cannot take focus.
          if (doc.activeElement !== dialog) focus("content");
        }
      }
    });
  };
  doc.addEventListener("focusout", recover);

  // A request names a destination React has not committed yet, so it retries as the
  // DOM changes. User input cancels it, and it gives up after two seconds.
  let pending: WorkspaceFocusTarget | undefined;
  let pendingPane: string | undefined;
  let frame = 0;
  let deadline = 0;
  let cancelOnInput = false;
  const observer = new MutationObserver(() => schedule());
  const cancelRequest = () => {
    pending = undefined;
    pendingPane = undefined;
    cancelOnInput = false;
    observer.disconnect();
    cancelAnimationFrame(frame);
    clearTimeout(deadline);
  };
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (
        pending &&
        focus(pending.area, pending.restore, pending.selector, pendingPane, pending.surface)
      )
        cancelRequest();
    });
  };
  const request = (target: WorkspaceFocusTarget) => {
    cancelRequest();
    pending = target;
    pendingPane =
      target.tab ??
      paneId(doc.activeElement) ??
      doc.querySelector<HTMLElement>('[data-layout-pane-focused="true"]')?.dataset.layoutTabId;
    // The key or click that made the request may still be propagating.
    queueMicrotask(() => {
      if (pending === target) cancelOnInput = true;
    });
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["inert", "aria-hidden", "data-workspace-unavailable"],
    });
    deadline = window.setTimeout(cancelRequest, 2000);
    schedule();
  };
  const onUserInput = () => {
    if (cancelOnInput) cancelRequest();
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
        if (view || !next.activeSurfaceId) requestWorkspaceFocus({ area: "panel" }, view?.document);
        else
          requestWorkspaceFocus({
            area: "panel",
            surface: { threadKey, surfaceId: next.activeSurfaceId },
          });
      }
    }
  });
  const stopRoute = router.subscribe("onResolved", ({ fromLocation, toLocation }) => {
    const page = layoutRoutePage(toLocation);
    if (page && fromLocation?.pathname !== toLocation.pathname)
      requestWorkspaceFocus({ area: page.kind });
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

/** Puts the keyboard in the message box of the side chat a surface tab shows. */
export function requestSideChatComposerFocus(threadRef: ScopedThreadRef, surfaceId: string) {
  const threadId = surfaceId.slice("thread:".length);
  requestWorkspaceFocus({
    area: "panel",
    surface: { threadKey: scopedThreadKey(threadRef), surfaceId },
    selector: `[data-side-chat-pane="${CSS.escape(threadId)}"] [data-workspace-area="composer"] [contenteditable="true"]`,
  });
}

/** Where the keyboard is now, as a request that puts it back there later. */
export function readWorkspaceFocusTarget(): WorkspaceFocusTarget | null {
  const area = document.activeElement ? workspaceArea(document.activeElement) : null;
  const name = area?.dataset.workspaceArea;
  if (!area || !name) return null;
  const tab = paneId(area);
  return tab === undefined ? { area: name } : { area: name, tab };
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
