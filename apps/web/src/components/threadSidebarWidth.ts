export const THREAD_SIDEBAR_WIDTH_STORAGE_KEY = "chat_thread_sidebar_width";
const THREAD_SIDEBAR_DEFAULT_WIDTH = 16 * 16;
const THREAD_SIDEBAR_MIN_WIDTH_REM = 13;
const THREAD_SIDEBAR_MIN_WIDTH = THREAD_SIDEBAR_MIN_WIDTH_REM * 16;
export const THREAD_MAIN_CONTENT_MIN_WIDTH = 40 * 16;

// The sidebar's rows and footer are sized in rem, so a larger interface font needs a wider minimum.
export function resolveThreadSidebarMinimumWidth(
  brandWidth: number,
  interfaceFontSize: number,
): number {
  return Math.max(
    THREAD_SIDEBAR_MIN_WIDTH,
    THREAD_SIDEBAR_MIN_WIDTH_REM * interfaceFontSize,
    Math.ceil(brandWidth),
  );
}

export function resolveThreadSidebarMaximumWidth(
  viewportWidth: number,
  minimumWidth = THREAD_SIDEBAR_MIN_WIDTH,
  reservedLeftWidth = 0,
): number {
  return Math.max(
    minimumWidth,
    Math.floor(viewportWidth) - reservedLeftWidth - THREAD_MAIN_CONTENT_MIN_WIDTH,
  );
}

export function clampThreadSidebarWidth(
  width: number,
  minimumWidth: number,
  maximumWidth: number,
): number {
  return Math.min(maximumWidth, Math.max(minimumWidth, width));
}

export function resolveInitialThreadSidebarWidth(storedWidth: number | null): number {
  return storedWidth === null
    ? THREAD_SIDEBAR_DEFAULT_WIDTH
    : Math.max(THREAD_SIDEBAR_MIN_WIDTH, storedWidth);
}
