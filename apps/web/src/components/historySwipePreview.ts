import type { AnyRouter } from "@tanstack/react-router";
import { subscribeRenderedAppearance } from "../hooks/useTheme";
import { hasPendingHistoryMove, type HistoryDirection } from "../navigationHistory";
import { getThemePreviewAppearance } from "../themePalette";

const conversation =
  'main[data-slot="sidebar-inset"]:not([inert]) [data-chat-column]:not([inert]) [data-workspace-area="conversation"]';
const popup =
  '[data-slot$="-popup"], [data-slot$="-backdrop"], [role="dialog"], [role="alertdialog"]';
const readPane = () => document.querySelector<HTMLElement>(conversation);

function readRect() {
  const pane = readPane();
  if (!pane || pane.querySelector('[data-timeline-loading="true"]')) return null;
  const { x, y, width, bottom } = pane.getBoundingClientRect();
  const composer = pane
    .closest("[data-chat-column]")
    ?.querySelector("[data-chat-composer-overlay]");
  const height = Math.round(Math.min(bottom, composer?.getBoundingClientRect().top ?? bottom) - y);
  return height > 0 && width > 0 ? { pane, x, y, width: Math.round(width), height } : null;
}

type PaneRect = NonNullable<ReturnType<typeof readRect>>;

function popupOverlaps({ x, y, width, height }: PaneRect) {
  for (const element of document.querySelectorAll<HTMLElement>(popup)) {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const { left, top, right, bottom } = element.getBoundingClientRect();
    if (left < x + width && right > x && top < y + height && bottom > y) return true;
  }
  return false;
}

const containsPopup = (node: Node) =>
  node instanceof Element && (node.matches(popup) || node.querySelector(popup) !== null);
const popupChanged = (records: MutationRecord[]) =>
  records.some(({ type, target, addedNodes, removedNodes }) =>
    type === "attributes"
      ? containsPopup(target)
      : Array.from(addedNodes).some(containsPopup) || Array.from(removedNodes).some(containsPopup),
  );

export function createHistorySwipePreview(router: AnyRouter) {
  const bridge = window.desktopBridge;
  if (!bridge?.captureHistoryPane || !window.navigation) return;
  const capture = bridge.captureHistoryPane;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const snapshots = new Map<string, { image: HTMLImageElement; size: string }>();
  const root = document.documentElement;
  const sizeKey = ({ x, y, width, height }: PaneRect) =>
    `${x},${y}/${width}x${height}/${root.classList.contains("dark")}/${root.dataset.themeId ?? ""}`;
  let timer: number;
  let generation = 0;
  const lifetime = new AbortController();
  let overlay: HTMLDivElement | null = null;
  let dismiss = () => {};
  const canPreview = () => !reducedMotion.matches && getThemePreviewAppearance() === null;
  const canCapture = () => !lifetime.signal.aborted && !overlay && !document.hidden && canPreview();
  const readRenderedEntry = () => {
    // The browser can commit a history entry before the router replaces the old conversation.
    const key = router.state.resolvedLocation?.state.__TSR_key;
    const state = window.history.state as { __TSR_key?: string } | null;
    return key && !router.state.isLoading && key === state?.__TSR_key
      ? window.navigation.currentEntry
      : null;
  };

  async function save(version: number) {
    const entry = readRenderedEntry();
    const rect = readRect();
    if (!entry || !rect || !canCapture()) {
      popupObserver.disconnect();
      return;
    }
    // Popups render in portals outside the conversation. Watch only while capturing or blocked.
    popupObserver.observe(document.body, {
      subtree: true,
      childList: true,
      attributeFilter: ["data-open", "data-closed", "hidden"],
    });
    if (popupOverlaps(rect)) return;
    const size = sizeKey(rect);
    try {
      const src = await capture([rect.x, rect.y, rect.width, rect.height]);
      if (!src) return;
      const image = new Image();
      image.src = src;
      await image.decode();
      if (popupChanged(popupObserver.takeRecords())) schedule();
      const after = readRect();
      if (
        version !== generation ||
        !canCapture() ||
        readRenderedEntry() !== entry ||
        !after ||
        after.pane !== rect.pane ||
        sizeKey(after) !== size ||
        popupOverlaps(after)
      )
        return;
      snapshots.delete(entry.key);
      snapshots.set(entry.key, { image, size });
      if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
    } finally {
      if (version === generation && !popupOverlaps(rect)) popupObserver.disconnect();
    }
  }

  const schedule = () => {
    const version = ++generation;
    clearTimeout(timer);
    timer = window.setTimeout(() => void save(version).catch(() => undefined), 180);
  };
  const popupObserver = new MutationObserver((records) => {
    if (popupChanged(records)) schedule();
  });
  const stopCapture = () => {
    generation += 1;
    clearTimeout(timer);
    popupObserver.disconnect();
  };
  const invalidate = () => {
    const entry = window.navigation.currentEntry;
    if (entry) snapshots.delete(entry.key);
    schedule();
  };
  const onScroll = (event: Event) => {
    if (event.target instanceof Element && event.target.closest(conversation)) invalidate();
  };
  const observer = new MutationObserver((records) => {
    if (bindPane() || records.some(({ target }) => observedPane?.contains(target))) invalidate();
  });
  let observedPane: HTMLElement | null | undefined;
  function bindPane() {
    const pane = readPane();
    if (pane === observedPane) return false;
    observer.disconnect();
    observedPane = pane;
    if (pane) {
      observer.observe(pane, {
        subtree: true,
        childList: true,
        characterData: true,
        attributeFilter: ["data-timeline-loading"],
      });
      for (let parent = pane.parentElement; parent; parent = parent.parentElement) {
        observer.observe(parent, { childList: true, attributeFilter: ["inert"] });
      }
    } else {
      observer.observe(document.body, { childList: true, subtree: true });
    }
    return true;
  }
  const onRender = () => {
    if (bindPane()) invalidate();
    else schedule();
  };
  const unsubscribeRoute = router.subscribe("onResolved", onRender);
  const cancel = () => dismiss();
  const refresh = () => {
    cancel();
    schedule();
  };
  const unsubscribeAppearance = subscribeRenderedAppearance(() => {
    snapshots.clear();
    refresh();
  });
  const signal = lifetime.signal;
  window.navigation.addEventListener("currententrychange", stopCapture, { signal });
  document.addEventListener("scroll", onScroll, { capture: true, signal });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("resize", refresh, { signal });
  onRender();
  return {
    dismiss: cancel,
    start(direction: HistoryDirection) {
      dismiss();
      if (bindPane()) invalidate();
      if (hasPendingHistoryMove()) return null;
      const entry = readRenderedEntry();
      const rect = readRect();
      if (!entry || !rect || !canPreview()) return null;
      const sign = direction === "back" ? 1 : -1;
      const next = window.navigation.entries()[entry.index - sign];
      const from = snapshots.get(entry.key);
      const to = next && snapshots.get(next.key);
      const size = sizeKey(rect);
      if (from?.size !== size || to?.size !== size) return null;

      const frame = document.createElement("div");
      frame.className = "pointer-events-none fixed z-10 overflow-hidden";
      frame.setAttribute("aria-hidden", "true");
      frame.style.cssText = `left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px`;
      const layers = [from.image, to.image];
      for (const image of layers) {
        image.className = "absolute inset-0 size-full";
        image.style.transition = "";
      }
      frame.append(...layers);
      document.body.append(frame);
      overlay = frame;
      let deadline: number;
      const close = () => {
        if (overlay !== frame) return;
        clearTimeout(deadline);
        frame.remove();
        overlay = null;
        schedule();
      };
      dismiss = close;
      const track = (distance: number) => {
        if (overlay !== frame) return false;
        layers.forEach((image, index) => {
          const x = (Math.min(distance, rect.width) - index * rect.width) * sign;
          image.style.transform = `translateX(${x}px)`;
        });
        return true;
      };
      return {
        track,
        finish(commit: boolean) {
          if (overlay !== frame) return;
          for (const image of layers) image.style.transition = "transform 130ms ease-out";
          track(commit ? rect.width : 0);
          deadline = window.setTimeout(close, commit ? 260 : 130);
        },
      };
    },
    dispose() {
      lifetime.abort();
      observer.disconnect();
      dismiss();
      stopCapture();
      unsubscribeRoute();
      unsubscribeAppearance();
    },
  };
}
