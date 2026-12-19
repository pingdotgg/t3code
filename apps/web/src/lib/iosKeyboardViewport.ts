/**
 * Keeps the iOS WebKit shell (`html[data-ios-viewport]`) locked to
 * `min(visualViewport.height, innerHeight)` so `100svh`/`100dvh` never traps
 * the composer behind the Safari or Brave iOS software keyboard even when
 * `window.innerHeight` shrinks alongside `visualViewport.height`.
 */

/** Marks `<html>` on iOS WebKit so index.css replaces `100svh`/`100dvh` with `--ios-viewport-height`. */
const IOS_VIEWPORT_ATTRIBUTE = "data-ios-viewport";
/** Marks `<html>` while the software keyboard is open (collapses bottom safe-area gap and locks header/composer drag). */
const IOS_KEYBOARD_ATTRIBUTE = "data-ios-keyboard";
const VIEWPORT_HEIGHT_VAR = "--ios-viewport-height";

// Smallest iPhone software keyboard is ~216 pt. Compare against both `innerHeight` (Safari) and
// per-orientation baseline height (Brave iOS, where `innerHeight` can shrink together with
// `visualViewport.height`).
const KEYBOARD_MIN_PX = 100;
// Ignore tiny fractional WebKit scale drift (~1.01) while still stepping aside for user pinch zoom.
const ZOOM_EPSILON = 0.05;
// Multi-step iOS WebKit keyboard + drawer animation settle delays (ms).
const SETTLE_DELAYS_MS = [120, 320, 600, 1000] as const;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

interface ViewportReading {
  readonly innerHeight: number;
  readonly height: number;
  readonly offsetTop: number;
  readonly scale: number;
  readonly baselineHeight: number;
  readonly editing: boolean;
  readonly devicePixelRatio: number;
}

interface ViewportPin {
  readonly height: number;
  readonly top: number;
  readonly keyboardOpen: boolean;
}

const toDevicePixels = (value: number, ratio: number) => {
  const r = ratio > 0 ? ratio : 1;
  return Math.round(value * r) / r;
};

/** Computes the exact shell height, pan offset, and keyboard state, or null when user is actively pinch-zoomed. */
function resolveViewportPin(reading: ViewportReading): ViewportPin | null {
  if (Math.abs(reading.scale - 1) > ZOOM_EPSILON) return null;
  // In Brave iOS, window.innerHeight can lag behind visualViewport.height after keyboard dismiss
  // (e.g. when opening a drawer while blurring the composer). Once visualViewport has returned
  // to full height and nothing is focused for editing, do not stay trapped at the stale innerHeight.
  const innerStaleAfterBlur =
    !reading.editing &&
    reading.innerHeight > 0 &&
    reading.height > reading.innerHeight &&
    reading.baselineHeight - reading.height < KEYBOARD_MIN_PX;
  const effectiveHeight =
    reading.innerHeight > 0 && !innerStaleAfterBlur
      ? Math.min(reading.height, reading.innerHeight)
      : reading.height;
  const height = toDevicePixels(Math.max(0, effectiveHeight), reading.devicePixelRatio);
  const top = toDevicePixels(Math.max(0, reading.offsetTop), reading.devicePixelRatio);
  const shrunkFromInner =
    !innerStaleAfterBlur && reading.innerHeight - reading.height >= KEYBOARD_MIN_PX;
  const shrunkFromBaseline = reading.baselineHeight - effectiveHeight >= KEYBOARD_MIN_PX;
  const keyboardOpen = shrunkFromInner || shrunkFromBaseline || (reading.editing && top > 0);
  return { height, top, keyboardOpen };
}

/** iPhone, iPod, and iPad WebKit (Safari, Brave, Chrome), including iPad Desktop mode and UA masking. */
function isAppleTouchDevice(
  nav: Pick<Navigator, "userAgent" | "maxTouchPoints">,
  css?: Pick<typeof CSS, "supports"> | null,
): boolean {
  if (/\b(iPhone|iPad|iPod)\b/.test(nav.userAgent)) return true;
  if (/\bMacintosh\b/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1) return true;
  if (/\bAndroid\b/i.test(nav.userAgent)) return false;
  try {
    if (css?.supports?.("-webkit-touch-callout", "none")) return true;
  } catch {
    // Ignore environments with non-standard CSS.supports.
  }
  return false;
}

/** Whether focusing this element opens the software keyboard. */
function isEditableElement(element: Element | null | undefined): boolean {
  if (
    !element ||
    element.isConnected === false ||
    typeof (element as HTMLElement).isContentEditable !== "boolean"
  ) {
    return false;
  }
  const tag = element.tagName;
  if (tag === "TEXTAREA") {
    const area = element as HTMLTextAreaElement;
    return !area.readOnly && !area.disabled;
  }
  if (tag === "INPUT") {
    const input = element as HTMLInputElement;
    return !input.readOnly && !input.disabled && !NON_TEXT_INPUT_TYPES.has(input.type);
  }
  return (element as HTMLElement).isContentEditable;
}

/**
 * iOS zooms into any focused field whose text is under 16 px and stays zoomed after it closes.
 * `maximum-scale=1` stops that automatic focus zoom on iOS while still allowing user pinch zoom
 * (iOS 10+). Set on Apple touch devices only so Android never loses pinch zoom.
 */
function preventFocusZoom(doc: Document): void {
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta || /maximum-scale/.test(meta.content)) return;
  meta.content = `${meta.content}, maximum-scale=1`;
}

/**
 * Installs the always-synced iOS visual-viewport shell on Apple touch devices and returns its
 * cleanup. Does nothing on desktop or Android. Every style write is deduplicated so rapid
 * pan/scroll events stay cheap.
 */
export function installIosKeyboardViewport(win: Window = window): () => void {
  const viewport = win.visualViewport;
  const css = (win as Window & { CSS?: Pick<typeof CSS, "supports"> }).CSS;
  if (!viewport || !isAppleTouchDevice(win.navigator, css)) return () => {};
  const doc = win.document;
  const html = doc.documentElement;
  preventFocusZoom(doc);
  html.setAttribute(IOS_VIEWPORT_ATTRIBUTE, "");

  let applied: ViewportPin | null = null;
  let appliedRoot: HTMLElement | null = null;
  let lastWidthBucket = Math.round((viewport.width || win.innerWidth || 0) / 16);
  let baselineHeight = Math.max(viewport.height, win.innerHeight || 0);
  const settleTimers = new Set<ReturnType<typeof setTimeout>>();
  let rafId: number | null = null;

  const clearSettle = () => {
    for (const id of settleTimers) clearTimeout(id);
    settleTimers.clear();
    if (rafId !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const resetRootStyles = () => {
    if (appliedRoot) {
      appliedRoot.style.removeProperty("height");
      appliedRoot.style.removeProperty("transform");
    }
    html.removeAttribute(IOS_KEYBOARD_ATTRIBUTE);
    html.removeAttribute(IOS_VIEWPORT_ATTRIBUTE);
    html.style?.removeProperty?.(VIEWPORT_HEIGHT_VAR);
    applied = null;
    appliedRoot = null;
  };

  const keepTimelineNearBottom = () => {
    try {
      const scroller = doc.querySelector?.<HTMLElement>(".messages-timeline-scroll");
      if (!scroller) return;
      const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      if (distFromBottom >= 0 && distFromBottom <= 140) {
        scroller.scrollTop = scroller.scrollHeight;
      }
    } catch {
      // Ignore synthetic DOM fixtures without layout metrics.
    }
  };

  const applyPin = (next: ViewportPin, editing: boolean) => {
    const root = doc.getElementById("root");
    if (!root) return;
    if (appliedRoot && appliedRoot !== root) {
      appliedRoot.style.removeProperty("height");
      appliedRoot.style.removeProperty("transform");
      applied = null;
    }
    appliedRoot = root;
    if (!html.hasAttribute(IOS_VIEWPORT_ATTRIBUTE)) {
      html.setAttribute(IOS_VIEWPORT_ATTRIBUTE, "");
    }

    const wasKeyboardOpen = applied?.keyboardOpen ?? false;
    if (applied?.height !== next.height) {
      const px = `${next.height}px`;
      html.style?.setProperty?.(VIEWPORT_HEIGHT_VAR, px);
      root.style.height = px;
    }
    // Always set transform on #root so position:fixed children stay welded to #root's frame
    // and never separate from <header data-chat-header> during an iOS pan.
    if (applied?.top !== next.top) {
      root.style.transform = `translate3d(0, ${next.top}px, 0)`;
    }
    if (next.keyboardOpen !== wasKeyboardOpen) {
      if (next.keyboardOpen) html.setAttribute(IOS_KEYBOARD_ATTRIBUTE, "");
      else html.removeAttribute(IOS_KEYBOARD_ATTRIBUTE);
    }

    // With html/body locked to overflow:hidden and min-height:0, the document itself should never stay scrolled.
    if (win.scrollY !== 0 || win.scrollX !== 0) {
      win.scrollTo(0, 0);
    }

    applied = next;
    if (next.keyboardOpen && !wasKeyboardOpen && editing) {
      keepTimelineNearBottom();
    }
  };

  const sync = (editing = isEditableElement(doc.activeElement)) => {
    const widthBucket = Math.round((viewport.width || win.innerWidth || 0) / 16);
    if (widthBucket !== lastWidthBucket) {
      lastWidthBucket = widthBucket;
      baselineHeight = Math.max(viewport.height, win.innerHeight || 0);
    } else if (!editing && Math.abs(viewport.scale - 1) <= ZOOM_EPSILON) {
      const candidate = Math.max(viewport.height, win.innerHeight || 0);
      if (candidate > baselineHeight) baselineHeight = candidate;
    }

    const next = resolveViewportPin({
      innerHeight: win.innerHeight,
      height: viewport.height,
      offsetTop: viewport.offsetTop,
      scale: viewport.scale,
      baselineHeight,
      editing,
      devicePixelRatio: win.devicePixelRatio,
    });
    if (next === null) {
      // User is actively pinch-zoomed: clear keyboard pin so pinch-zoom pan stays natural.
      if (applied !== null) resetRootStyles();
      return;
    }
    applyPin(next, editing);
  };

  const scheduleSettle = () => {
    clearSettle();
    if (typeof win.requestAnimationFrame === "function") {
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        sync();
      });
    }
    for (const delay of SETTLE_DELAYS_MS) {
      const id = setTimeout(() => {
        settleTimers.delete(id);
        sync();
      }, delay);
      settleTimers.add(id);
    }
  };

  const onViewportResize = () => {
    sync();
    scheduleSettle();
  };
  const onViewportScroll = () => {
    sync();
    if (applied?.keyboardOpen && !isEditableElement(doc.activeElement)) {
      scheduleSettle();
    }
  };
  const onInteraction = () => {
    // Passive self-heal: if Brave/Safari dropped the final keyboard-dismiss resize event during
    // a sidebar or focus race, the next tap recovers full viewport height immediately.
    if (
      applied?.keyboardOpen ||
      (applied !== null && baselineHeight - applied.height >= KEYBOARD_MIN_PX)
    ) {
      sync();
      scheduleSettle();
    }
  };
  const onFocusIn = () => {
    sync(isEditableElement(doc.activeElement));
    scheduleSettle();
  };
  const onFocusOut = (event: FocusEvent) => {
    const nextEditable = isEditableElement(event.relatedTarget as Element | null);
    sync(nextEditable);
    scheduleSettle();
  };
  const onOrientation = () => {
    baselineHeight = Math.max(viewport.height, win.innerHeight || 0);
    sync();
    scheduleSettle();
  };
  const onVisibility = () => {
    if (doc.visibilityState === "visible") {
      sync();
      scheduleSettle();
    }
  };

  viewport.addEventListener("resize", onViewportResize);
  viewport.addEventListener("scroll", onViewportScroll);
  win.addEventListener("resize", onViewportResize);
  win.addEventListener("orientationchange", onOrientation);
  win.addEventListener("pageshow", onViewportResize);
  doc.addEventListener("focusin", onFocusIn);
  doc.addEventListener("focusout", onFocusOut);
  doc.addEventListener("visibilitychange", onVisibility);
  doc.addEventListener("pointerup", onInteraction, { passive: true, capture: true });
  doc.addEventListener("touchend", onInteraction, { passive: true, capture: true });

  sync();
  return () => {
    clearSettle();
    viewport.removeEventListener("resize", onViewportResize);
    viewport.removeEventListener("scroll", onViewportScroll);
    win.removeEventListener("resize", onViewportResize);
    win.removeEventListener("orientationchange", onOrientation);
    win.removeEventListener("pageshow", onViewportResize);
    doc.removeEventListener("focusin", onFocusIn);
    doc.removeEventListener("focusout", onFocusOut);
    doc.removeEventListener("visibilitychange", onVisibility);
    doc.removeEventListener("pointerup", onInteraction, true);
    doc.removeEventListener("touchend", onInteraction, true);
    resetRootStyles();
    html.removeAttribute(IOS_VIEWPORT_ATTRIBUTE);
  };
}
