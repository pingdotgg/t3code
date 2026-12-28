const STUDIO_PATHNAME = "/studio";

/** Whether `url` is the app's `/studio` page; the renderer routes with hash history, so `#/studio?…`. */
export function isStudioPagePath(url: URL): boolean {
  return (
    url.pathname === STUDIO_PATHNAME ||
    url.hash === `#${STUDIO_PATHNAME}` ||
    url.hash.startsWith(`#${STUDIO_PATHNAME}?`)
  );
}

/**
 * The split-layout slot for a renderer window, read from the URL its preload ran for, before any
 * page script: a Studio window keeps its own slot instead of sharing the main window's.
 */
export function windowSlotIdForUrl(href: string): "main" | "studio" {
  try {
    return isStudioPagePath(new URL(href)) ? "studio" : "main";
  } catch {
    return "main";
  }
}
