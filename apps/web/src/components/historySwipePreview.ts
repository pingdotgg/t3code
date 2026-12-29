import type { AnyRouter } from "@tanstack/react-router";
import type { HistoryDirection } from "../navigationHistory";

const conversation =
  'main[data-slot="sidebar-inset"]:not([inert]) [data-chat-column]:not([inert]) [data-workspace-area="conversation"]';

function readRect() {
  const pane = document.querySelector<HTMLElement>(conversation);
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
  const sizeKey = ({ width, height }: NonNullable<ReturnType<typeof readRect>>) =>
    `${width}x${height}/${document.documentElement.classList.contains("dark")}`;
  let timer: number;
  const lifetime = new AbortController();
  let overlay: HTMLDivElement | null = null;
  let dismiss = () => {};
  const canCapture = () =>
    !lifetime.signal.aborted && !overlay && !document.hidden && !reducedMotion.matches;

  async function save() {
    const entry = window.navigation.currentEntry;
    const rect = readRect();
    if (!entry || !rect || !canCapture()) return;
    const size = sizeKey(rect);
    const src = await capture([rect.x, rect.y, rect.width, rect.height]);
    if (!src) return;
    const image = new Image();
    image.src = src;
    await image.decode();
    if (!canCapture() || window.navigation.currentEntry !== entry || sizeKey(rect) !== size) return;
    snapshots.delete(entry.key);
    snapshots.set(entry.key, { image, size });
    if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
  }

  const schedule = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void save().catch(() => undefined), 180);
  };
  const onScroll = (event: Event) => {
    if (!(event.target instanceof Element && event.target.closest(conversation))) return;
    const entry = window.navigation.currentEntry;
    if (entry) snapshots.delete(entry.key);
    schedule();
  };
  const unsubscribe = router.subscribe("onRendered", schedule);
  const cancel = () => dismiss();
  const signal = lifetime.signal;
  document.addEventListener("scroll", onScroll, { capture: true, signal });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("resize", cancel, { signal });
  schedule();
  return {
    start(direction: HistoryDirection) {
      dismiss();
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
        layers.forEach((image, index) => {
          const x = (Math.min(distance, rect.width) - index * rect.width) * sign;
          image.style.transform = `translateX(${x}px)`;
        });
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
      dismiss();
      clearTimeout(timer);
      unsubscribe();
    },
  };
}
