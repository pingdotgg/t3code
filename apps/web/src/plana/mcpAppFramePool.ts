import type { WorkspaceMcpAppPage } from "./workspaceMcpApps";

const MCP_APP_FRAME_POOL_LIMIT = 6;

/**
 * An app iframe kept mounted after the user leaves it. `key` is the page's `uiUrl`, which names
 * the workspace, the app and its UI version, so a frame never outlives the UI it loaded.
 */
export interface PooledMcpAppFrame {
  readonly key: string;
  readonly slug: string;
  readonly lastUsed: number;
}

/** The page a route opens. A hidden app resolves to none, so it neither renders nor calls tools. */
export function visibleWorkspaceMcpPage(
  pages: ReadonlyArray<WorkspaceMcpAppPage>,
  slug: string,
  hiddenSlugs: ReadonlyArray<string>,
): WorkspaceMcpAppPage | undefined {
  return hiddenSlugs.includes(slug) ? undefined : pages.find((page) => page.slug === slug);
}

/** Frames that may stay mounted in the background: listed, not hidden, and with a versioned UI. */
export function keepAliveFrameKeys(
  pages: ReadonlyArray<WorkspaceMcpAppPage>,
  hiddenSlugs: ReadonlyArray<string>,
): ReadonlySet<string> {
  return new Set(
    pages
      .filter((page) => page.version !== undefined && !hiddenSlugs.includes(page.slug))
      .map((page) => page.uiUrl),
  );
}

/**
 * The pool after showing `active`: it is marked most recent, frames that may no longer stay
 * mounted are dropped, and the least recently used go past `limit`. Order is insertion order,
 * because moving a mounted iframe in the DOM reloads it.
 */
export function nextFramePool(
  pool: ReadonlyArray<PooledMcpAppFrame>,
  active: WorkspaceMcpAppPage | undefined,
  keepAlive: ReadonlySet<string>,
  limit = MCP_APP_FRAME_POOL_LIMIT,
): ReadonlyArray<PooledMcpAppFrame> {
  const tick = Math.max(0, ...pool.map((entry) => entry.lastUsed)) + 1;
  let next = pool.filter((entry) => keepAlive.has(entry.key) || entry.key === active?.uiUrl);
  if (active) {
    const existing = next.find((entry) => entry.key === active.uiUrl);
    const isMostRecent = existing !== undefined && existing.lastUsed === tick - 1;
    if (!isMostRecent) {
      next = existing
        ? next.map((entry) => (entry === existing ? { ...entry, lastUsed: tick } : entry))
        : [...next, { key: active.uiUrl, slug: active.slug, lastUsed: tick }];
    }
  }
  while (next.length > limit) {
    const evict = next
      .filter((entry) => entry.key !== active?.uiUrl)
      .reduce((oldest, entry) => (entry.lastUsed < oldest.lastUsed ? entry : oldest));
    next = next.filter((entry) => entry !== evict);
  }
  return next.length === pool.length && next.every((entry, i) => entry === pool[i]) ? pool : next;
}
