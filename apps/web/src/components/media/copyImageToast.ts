const LOADING_DELAY_MS = 150;
const MIN_LOADING_VISIBLE_MS = 300;
export const SUCCESS_TIMEOUT_MS = 3000;
export const COPY_IMAGE_TOAST_ID = "copy-image-feedback";

let latestCopyImageRun = 0;
let loadingVisibleUntil = 0;

/** The newest copy-image attempt owns the shared toast; older runs must not overwrite it. */
export function beginCopyImageToastRun(): { readonly isCurrent: () => boolean } {
  const run = ++latestCopyImageRun;
  return { isCurrent: () => run === latestCopyImageRun };
}

interface DelayedProgressToastOptions {
  readonly isCurrent: () => boolean;
  readonly onLoading: () => void;
  readonly onSuccess: () => void;
}

export async function runDelayedProgressToast<T>(
  task: () => Promise<T>,
  options: DelayedProgressToastOptions,
): Promise<T> {
  let loadingTimer: ReturnType<typeof globalThis.setTimeout> | null = null;

  const clearLoadingTimer = () => {
    if (loadingTimer === null) return;
    globalThis.clearTimeout(loadingTimer);
    loadingTimer = null;
  };

  loadingTimer = globalThis.setTimeout(() => {
    loadingTimer = null;
    if (!options.isCurrent()) return;
    // All copy attempts share one toast, so its minimum visible time is shared too.
    loadingVisibleUntil = Math.max(loadingVisibleUntil, performance.now() + MIN_LOADING_VISIBLE_MS);
    options.onLoading();
  }, LOADING_DELAY_MS);

  try {
    const value = await task();
    clearLoadingTimer();
    if (options.isCurrent()) {
      const remainingMs = loadingVisibleUntil - performance.now();
      if (remainingMs > 0) {
        await new Promise<void>((resolve) => {
          globalThis.setTimeout(resolve, remainingMs);
        });
      }
      if (options.isCurrent()) {
        loadingVisibleUntil = 0;
        options.onSuccess();
      }
    }
    return value;
  } catch (error) {
    clearLoadingTimer();
    if (options.isCurrent()) loadingVisibleUntil = 0;
    throw error;
  }
}
