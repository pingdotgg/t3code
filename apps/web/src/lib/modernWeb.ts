export interface ImeKeyDownEventLike {
  readonly key: string;
  readonly isComposing?: boolean | undefined;
  readonly keyCode?: number | undefined;
  readonly nativeEvent?: {
    readonly isComposing?: boolean | undefined;
    readonly keyCode?: number | undefined;
  };
}

/**
 * Returns true when an Enter keydown event is part of an active IME composition
 * session (including Safari WebKit bug 165004 where confirming Enter emits keyCode 229
 * after compositionend).
 */
export function isImeComposingEnter(event: ImeKeyDownEventLike): boolean {
  if (event.key !== "Enter") return false;
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  );
}

/**
 * Yields control back to the browser main thread using `scheduler.yield()` when
 * available, falling back to a macrotask `setTimeout(0)` on engines without it.
 */
export function yieldToMain(): Promise<void> {
  const maybeScheduler = (
    globalThis as { readonly scheduler?: { readonly yield?: () => Promise<void> } }
  ).scheduler;
  if (typeof maybeScheduler?.yield === "function") {
    return maybeScheduler.yield();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Subscribes to scroll-settled notifications using the native `scrollend` event
 * when supported, or a debounced `scroll` fallback otherwise.
 */
export function addScrollEndListener(
  target: EventTarget,
  listener: () => void,
  debounceMs = 150,
): () => void {
  const supportsScrollEnd = typeof window !== "undefined" && "onscrollend" in window;
  if (supportsScrollEnd) {
    const handler = () => listener();
    target.addEventListener("scrollend", handler, { passive: true });
    return () => {
      target.removeEventListener("scrollend", handler);
    };
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  const onScroll = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      listener();
    }, debounceMs);
  };
  target.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    target.removeEventListener("scroll", onScroll);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}
