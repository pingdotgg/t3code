const SWITCH_DISTANCE = 60;
const VERTICAL_LOCK_DISTANCE = 30;
const GESTURE_GAP_MS = 180;
const easing = "cubic-bezier(0.2, 0.8, 0.2, 1)";

function listOf(sidebar: HTMLElement) {
  return sidebar.querySelector<HTMLElement>('[data-sidebar="content"]');
}

export function dealProfile(sidebar: HTMLElement, direction: number) {
  const list = listOf(sidebar);
  if (!list) return;
  list.style.transform = "";
  list.style.opacity = "";
  if (sidebar.ownerDocument.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches)
    return;
  list.animate(
    [
      { transform: `translateX(${direction * 28}px) scale(0.96)`, opacity: 0.35 },
      { transform: "none", opacity: 1 },
    ],
    { duration: 260, easing },
  );
}

function hasHorizontalScroller(path: readonly EventTarget[], view: Window): boolean {
  for (const element of path) {
    if (!(element instanceof Element) || element.scrollWidth <= element.clientWidth) continue;
    const { overflowX } = view.getComputedStyle(element);
    if (overflowX === "auto" || overflowX === "scroll") return true;
  }
  return false;
}

export function listenForProfileSwipes(sidebar: HTMLElement, step: (direction: number) => void) {
  const view = sidebar.ownerDocument.defaultView!;
  const reducedMotion = view.matchMedia("(prefers-reduced-motion: reduce)");
  let x = 0;
  let y = 0;
  let locked = false;
  let timer: number | undefined;
  const settle = () => {
    const list = listOf(sidebar);
    if (!list?.style.transform) return;
    const from = { transform: list.style.transform, opacity: list.style.opacity };
    list.style.transform = "";
    list.style.opacity = "";
    if (!reducedMotion.matches)
      list.animate([from, { transform: "none", opacity: 1 }], { duration: 160, easing });
  };
  const reset = () => {
    view.clearTimeout(timer);
    settle();
    x = 0;
    y = 0;
    locked = false;
  };
  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey || event.shiftKey || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return;
    if (x === 0 && y === 0 && hasHorizontalScroller(event.composedPath(), view)) {
      locked = true;
    }
    view.clearTimeout(timer);
    timer = view.setTimeout(reset, GESTURE_GAP_MS);
    if (locked) return;
    x += event.deltaX;
    y += event.deltaY;
    if (Math.abs(x) < 2 * Math.abs(y)) {
      if (Math.abs(y) >= VERTICAL_LOCK_DISTANCE) {
        settle();
        locked = true;
      }
      return;
    }
    if (Math.abs(x) >= SWITCH_DISTANCE) {
      locked = true;
      step(Math.sign(x));
      return;
    }
    if (reducedMotion.matches) return;
    const list = listOf(sidebar);
    if (!list) return;
    const progress = x / SWITCH_DISTANCE;
    list.style.transform = `translateX(${-18 * progress}px) scale(${1 - 0.015 * Math.abs(progress)})`;
    list.style.opacity = String(1 - 0.2 * Math.abs(progress));
  };
  // Electron reports the next touch even while momentum events are still arriving.
  const unsubscribe = view.desktopBridge?.onTrackpadScrollBegin(reset);
  sidebar.addEventListener("wheel", wheel, { passive: true });
  return () => {
    reset();
    unsubscribe?.();
    sidebar.removeEventListener("wheel", wheel);
  };
}
