import type { EnvironmentId, McpAppPagesState } from "@t3tools/contracts";
import type { McpAppReference } from "@t3tools/shared/mcpApp";

import type { McpAppToolCall } from "../components/chat/McpAppFrame";

const MCP_APP_FRAME_POOL_LIMIT = 6;

/** A page frame kept mounted after the user leaves it, so returning to it does not reload it. */
export interface PooledPageFrame {
  readonly environmentId: EnvironmentId;
  /** The pages server's settings when the page opened; a frame never outlives them. */
  readonly connection: string;
  readonly pageTool: string;
  /** The sidebar row the page last opened, if any; a new row reuses the frame. */
  readonly rowId: string | null;
  readonly document: McpAppReference;
  readonly toolCall: McpAppToolCall;
  readonly lastUsed: number;
}

export type PageFrameKey = Pick<PooledPageFrame, "environmentId" | "connection" | "pageTool">;

/** One live frame per page, per environment and pages server. */
export const poolKey = (entry: PageFrameKey) =>
  JSON.stringify([entry.environmentId, entry.connection, entry.pageTool]);

/** A redeployed document remounts the frame; a new row does not. */
export const frameKey = (entry: PooledPageFrame) =>
  `${poolKey(entry)}:${entry.document.attachmentId}`;

/** Pages that may stay mounted: listed by this environment's pages server, in an app not hidden. */
export function keepAliveKeys(input: {
  readonly environmentId: EnvironmentId;
  readonly connection: string | null;
  readonly state: McpAppPagesState | null;
  readonly hidden: ReadonlyArray<string>;
}): ReadonlySet<string> {
  const { environmentId, connection, state } = input;
  if (connection === null || state?._tag !== "ready") return new Set();
  return new Set(
    state.apps
      .filter((app) => !app.hidden && !input.hidden.includes(app.id))
      .flatMap((app) =>
        app.pages.map((page) => poolKey({ environmentId, connection, pageTool: page.pageTool })),
      ),
  );
}

/**
 * The pool after showing `active`: it is marked most recent with its latest document and call,
 * frames that may no longer stay mounted are dropped, and the least recently used go past `limit`.
 * Order is insertion order, because moving a mounted iframe in the DOM reloads it.
 */
export function nextFramePool(
  pool: ReadonlyArray<PooledPageFrame>,
  active: Omit<PooledPageFrame, "lastUsed"> | undefined,
  keep: ReadonlySet<string>,
  limit = MCP_APP_FRAME_POOL_LIMIT,
): ReadonlyArray<PooledPageFrame> {
  const activeKey = active === undefined ? undefined : poolKey(active);
  const tick = Math.max(0, ...pool.map((entry) => entry.lastUsed)) + 1;
  let next = pool.filter((entry) => keep.has(poolKey(entry)) || poolKey(entry) === activeKey);
  if (active !== undefined) {
    const existing = next.find((entry) => poolKey(entry) === activeKey);
    if (existing === undefined) {
      next = [...next, { ...active, lastUsed: tick }];
    } else if (
      existing.lastUsed !== tick - 1 ||
      existing.document !== active.document ||
      existing.toolCall !== active.toolCall ||
      existing.rowId !== active.rowId
    ) {
      const lastUsed = existing.lastUsed === tick - 1 ? existing.lastUsed : tick;
      next = next.map((entry) => (entry === existing ? { ...active, lastUsed } : entry));
    }
  }
  while (next.length > limit) {
    const evict = next
      .filter((entry) => poolKey(entry) !== activeKey)
      .reduce((oldest, entry) => (entry.lastUsed < oldest.lastUsed ? entry : oldest));
    next = next.filter((entry) => entry !== evict);
  }
  return next.length === pool.length && next.every((entry, i) => entry === pool[i]) ? pool : next;
}
