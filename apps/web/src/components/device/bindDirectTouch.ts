import type { createPhoneInteraction } from "@t3tools/client-runtime/device/phone-interaction";
import type { DesktopDirectTouchEvent } from "@t3tools/contracts";
import { hasOpenLayers, subscribeOpenLayers } from "~/components/ui/open-popups";
import { observeResize } from "../../lib/observeResize";

type PhoneInteraction = Pick<
  ReturnType<typeof createPhoneInteraction>,
  "begin" | "move" | "end" | "cancel"
>;

const TOUCH_CONTROLS = "[data-device-touch-controls]";
const TOUCH_PRESSABLE_CONTROL = `${TOUCH_CONTROLS} button`;
const TAP_SLOP_PX = 10;
const ALL_CONTACTS = 0;

let nextRegion = 0;
const covers = new Set<HTMLElement>();
const coverListeners = new Set<() => void>();

/**
 * Ref for a panel drawn over the 3D canvas. Native capture pauses while it overlaps the canvas,
 * so AppKit gives its inputs, selects, and scrolling ordinary touch input.
 */
export function coverDeviceTouch(element: HTMLElement | null) {
  if (!element) return;
  covers.add(element);
  for (const listener of coverListeners) listener();
  return () => {
    covers.delete(element);
    for (const listener of coverListeners) listener();
  };
}

const overlapsCover = (rect: DOMRect) =>
  [...covers].some((cover) => {
    const other = cover.getBoundingClientRect();
    return (
      other.width > 0 &&
      other.left < rect.right &&
      other.right > rect.left &&
      other.top < rect.bottom &&
      other.bottom > rect.top
    );
  });

const controlAt = (x: number, y: number) => {
  const control = document.elementFromPoint(x, y)?.closest(TOUCH_PRESSABLE_CONTROL);
  if (!(control instanceof HTMLElement)) return null;
  const disabled =
    (control instanceof HTMLButtonElement && control.disabled) ||
    control.getAttribute("aria-disabled") === "true" ||
    control.hasAttribute("data-disabled");
  return disabled ? null : control;
};

// The rail scrolls when the panel is too short for it, and native capture owns its contacts.
const scrollerOf = (target: Element) => {
  const rail = target.closest(TOUCH_CONTROLS);
  for (
    let at = target instanceof HTMLElement ? target : target.parentElement;
    at && rail?.contains(at);
    at = at.parentElement
  )
    if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY))
      return at;
  return null;
};

/**
 * Feeds the desktop's native touchscreen contacts over `canvas` into its 3D interaction. While
 * the canvas is registered, AppKit sends those contacts here instead of as mouse events, so a
 * tap that lands on a Device panel control above the canvas is pressed here too. Capture pauses
 * while a popup or dialog is open, because its backdrop covers the canvas.
 */
export function bindDirectTouch(canvas: HTMLCanvasElement, interaction: PhoneInteraction) {
  const { setDirectTouchRegion, onDirectTouch } = window.desktopBridge ?? {};
  if (!setDirectTouchRegion || !onDirectTouch) return null;

  const region = ++nextRegion;
  const down = new Set<number>();
  const contacts = new Set<number>();
  let tap: {
    contact: number;
    target: Element;
    control: HTMLElement | null;
    x: number;
    y: number;
  } | null = null;
  let swipe: { contact: number; scroller: HTMLElement; y: number; top: number } | null = null;
  let registered: string | null = null;

  const measure = () => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const width = Math.min(window.innerWidth, rect.right) - x;
    const height = Math.min(window.innerHeight, rect.bottom) - y;
    const next =
      width > 0 &&
      height > 0 &&
      canvas.checkVisibility() &&
      !hasOpenLayers() &&
      !overlapsCover(rect)
        ? { x, y, width, height }
        : null;
    const key = next && `${x},${y},${width},${height}`;
    if (key === registered) return;
    registered = key;
    setDirectTouchRegion({ region, rect: next });
  };
  const stopResize = observeResize(canvas, measure);
  coverListeners.add(measure);
  const stopLayers = subscribeOpenLayers(measure);
  window.addEventListener("resize", measure);
  window.addEventListener("scroll", measure, true);
  // A move without a resize leaves the region stale; AppKit then delivers a touch on the
  // uncovered canvas as a mouse event, which re-registers it for the next touch.
  canvas.addEventListener("pointerdown", measure);
  measure();

  const cancel = () => {
    tap = null;
    swipe = null;
    if (contacts.size === 0) return;
    contacts.clear();
    interaction.cancel();
  };
  const updateTap = (current: NonNullable<typeof tap>, event: DesktopDirectTouchEvent) => {
    if (event.contact !== current.contact) {
      if (event.phase === "begin") tap = null;
      return;
    }
    if (event.phase === "cancel") {
      tap = null;
    } else if (Math.hypot(event.x - current.x, event.y - current.y) > TAP_SLOP_PX) {
      tap = null;
      const scroller = event.phase === "move" ? scrollerOf(current.target) : null;
      if (!scroller) return;
      swipe = { contact: current.contact, scroller, y: current.y, top: scroller.scrollTop };
      updateSwipe(swipe, event);
    } else if (event.phase === "end") {
      tap = null;
      if (current.control && controlAt(event.x, event.y) === current.control)
        current.control.click();
    }
  };

  const updateSwipe = (current: NonNullable<typeof swipe>, event: DesktopDirectTouchEvent) => {
    if (event.contact !== current.contact) return;
    if (event.phase === "move") current.scroller.scrollTop = current.top - (event.y - current.y);
    else swipe = null;
  };

  const unsubscribe = onDirectTouch((event) => {
    if (event.region !== region) return;
    if (event.phase === "cancel" && event.contact === ALL_CONTACTS) {
      down.clear();
      return cancel();
    }
    // Only a contact that lands with no other finger down may start a tap or a gesture.
    const first = event.phase === "begin" && down.size === 0;
    if (event.phase === "begin") down.add(event.contact);
    else if (event.phase !== "move") down.delete(event.contact);
    if (tap) return updateTap(tap, event);
    if (swipe) return updateSwipe(swipe, event);
    const id = -event.contact;
    if (first) {
      measure();
      const target = document.elementFromPoint(event.x, event.y);
      if (target?.closest(TOUCH_CONTROLS)) {
        const control = controlAt(event.x, event.y);
        tap = { contact: event.contact, target, control, x: event.x, y: event.y };
        return;
      }
      if (target !== canvas) return;
    } else if (event.phase === "begin" ? contacts.size === 0 : !contacts.has(id)) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return cancel();
    const point = { x: (event.x - rect.left) / rect.width, y: (event.y - rect.top) / rect.height };
    switch (event.phase) {
      case "begin":
        if (!interaction.begin(id, point, { finger: true })) return;
        if (contacts.size === 0) {
          const application = canvas.closest('[role="application"]');
          if (application instanceof HTMLElement) application.focus({ preventScroll: true });
        }
        contacts.add(id);
        return;
      case "move":
        return interaction.move(id, point);
      case "end":
        contacts.delete(id);
        interaction.move(id, point);
        return interaction.end(id);
      case "cancel":
        contacts.delete(id);
        return interaction.cancel(id);
    }
  });

  return {
    cancel,
    dispose() {
      unsubscribe();
      stopResize();
      coverListeners.delete(measure);
      stopLayers();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      canvas.removeEventListener("pointerdown", measure);
      cancel();
      if (registered !== null) setDirectTouchRegion({ region, rect: null });
    },
  };
}
