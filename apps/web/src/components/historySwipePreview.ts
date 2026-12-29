import type { AnyRouter } from "@tanstack/react-router";
import { hasPendingHistoryMove, type HistoryDirection } from "../navigationHistory";

const conversation =
  'main[data-slot="sidebar-inset"]:not([inert]) [data-chat-column]:not([inert]) [data-workspace-area="conversation"]';
const readPane = () => document.querySelector<HTMLElement>(conversation);

function readRect() {
  const pane = readPane();
  if (!pane || pane.querySelector('[data-timeline-loading="true"]')) return null;
  const { x, y, width, bottom } = pane.getBoundingClientRect();
  const composer = pane
    .closest("[data-chat-column]")
    ?.querySelector("[data-chat-composer-overlay]");
  const height = Math.round(Math.min(bottom, composer?.getBoundingClientRect().top ?? bottom) - y);
  return height > 0 && width > 0 ? { x, y, width: Math.round(width), height } : null;
}

export function createHistorySwipePreview(router: AnyRouter) {
  const bridge = window.desktopBridge;
  if (!bridge?.captureHistoryPane || !window.navigation) return;
  const capture = bridge.captureHistoryPane;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const snapshots = new Map<string, { image: HTMLImageElement; size: string }>();
  const sizeKey = ({ x, y, width, height }: NonNullable<ReturnType<typeof readRect>>) =>
    `${x},${y}/${width}x${height}/${document.documentElement.classList.contains("dark")}`;
  let timer: number;
  let generation = 0;
  const lifetime = new AbortController();
  let overlay: HTMLDivElement | null = null;
  let dismiss = () => {};
  const canCapture = () =>
    !lifetime.signal.aborted && !overlay && !document.hidden && !reducedMotion.matches;

  async function save(version: number) {
    const entry = window.navigation.currentEntry;
    const rect = readRect();
    if (!entry || !rect || !canCapture()) return;
    const size = sizeKey(rect);
    const src = await capture([rect.x, rect.y, rect.width, rect.height]);
    if (!src) return;
    const image = new Image();
    image.src = src;
    await image.decode();
    const after = readRect();
    if (
      version !== generation ||
      !canCapture() ||
      window.navigation.currentEntry !== entry ||
      !after ||
      sizeKey(after) !== size
    )
      return;
    snapshots.delete(entry.key);
    snapshots.set(entry.key, { image, size });
    if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
  }

  const schedule = () => {
    const version = ++generation;
    clearTimeout(timer);
    timer = window.setTimeout(() => void save(version).catch(() => undefined), 180);
  };
  const invalidate = () => {
    const entry = window.navigation.currentEntry;
    if (entry) snapshots.delete(entry.key);
    schedule();
  };
  const onScroll = (event: Event) => {
    if (event.target instanceof Element && event.target.closest(conversation)) invalidate();
  };
  const observer = new MutationObserver(invalidate);
  let observedPane: HTMLElement | null = null;
  const onRender = () => {
    const pane = readPane();
    if (pane !== observedPane) {
      observer.disconnect();
      observedPane = pane;
      if (pane)
        observer.observe(pane, {
          subtree: true,
          childList: true,
          characterData: true,
          attributeFilter: ["data-timeline-loading"],
        });
    }
    schedule();
  };
  const unsubscribe = router.subscribe("onRendered", onRender);
  const cancel = () => dismiss();
  const signal = lifetime.signal;
  document.addEventListener("scroll", onScroll, { capture: true, signal });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener(
    "resize",
    () => {
      cancel();
      schedule();
    },
    { signal },
  );
  onRender();
  return {
    dismiss: cancel,
    start(direction: HistoryDirection) {
      dismiss();
      if (hasPendingHistoryMove()) return null;
      const entry = window.navigation.currentEntry;
      const rect = readRect();
      if (!entry || !rect || reducedMotion.matches) return null;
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
      clearTimeout(timer);
      unsubscribe();
    },
  };
}
