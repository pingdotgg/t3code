export const LOADING_DELAY_MS = 150;
export const MIN_LOADING_VISIBLE_MS = 300;
export const SUCCESS_TIMEOUT_MS = 3000;
export const COPY_IMAGE_TOAST_ID = "copy-image-feedback";

let latestCopyImageRun = 0;

/** The newest copy-image attempt owns the shared toast; older runs must not overwrite it. */
export function beginCopyImageToastRun(): { readonly isCurrent: () => boolean } {
  const run = ++latestCopyImageRun;
  return { isCurrent: () => run === latestCopyImageRun };
}

export interface DelayedToastTimers {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
}

export interface DelayedProgressToastOptions {
  readonly loadingDelayMs?: number;
  readonly minLoadingVisibleMs?: number;
  readonly onLoading: () => void;
  readonly onSuccess: () => void;
  readonly isCurrent?: () => boolean;
  readonly timers?: DelayedToastTimers;
}

const defaultTimers: DelayedToastTimers = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export async function runDelayedProgressToast<T>(
  task: () => Promise<T>,
  options: DelayedProgressToastOptions,
): Promise<T> {
  const timers = options.timers ?? defaultTimers;
  const loadingDelayMs = options.loadingDelayMs ?? LOADING_DELAY_MS;
  const minLoadingVisibleMs = options.minLoadingVisibleMs ?? MIN_LOADING_VISIBLE_MS;
  const isCurrent = () => options.isCurrent?.() !== false;

  let settled = false;
  let loadingShown = false;
  let loadingShownAt = 0;
  let loadingTimer: { readonly handle: unknown } | null = null;

  const clearLoadingTimer = () => {
    if (loadingTimer === null) return;
    timers.clearTimeout(loadingTimer.handle);
    loadingTimer = null;
  };

  const showLoading = () => {
    loadingTimer = null;
    if (settled || loadingShown || !isCurrent()) return;
    loadingShown = true;
    loadingShownAt = timers.now();
    options.onLoading();
  };

  loadingTimer = { handle: timers.setTimeout(showLoading, loadingDelayMs) };

  try {
    const value = await task();
    settled = true;
    clearLoadingTimer();
    if (loadingShown && isCurrent()) {
      const remainingMs = minLoadingVisibleMs - (timers.now() - loadingShownAt);
      if (remainingMs > 0) {
        await new Promise<void>((resolve) => {
          timers.setTimeout(resolve, remainingMs);
        });
      }
    }
    if (isCurrent()) options.onSuccess();
    return value;
  } catch (error) {
    settled = true;
    clearLoadingTimer();
    throw error;
  }
}
