/**
 * The page's own name (index.html), apps/web's APP_DISPLAY_NAME. Read when App first loads, before
 * any window title replaces it.
 */
export const APP_NAME = typeof document === "undefined" ? "T3 Code" : document.title;
