import type { McpAppPagesState } from "@t3tools/contracts";

export interface McpAppPageLink {
  readonly pageTool: string;
  readonly rowId: string | null;
}

const ROW_FRAGMENT = "#row=";

/**
 * The page a `ui://` link opens: one advertising the link, or the link as Executor wraps an app's
 * own URI (`ui://<slug>/<encoded uri>`). Among pages sharing it, the current page wins, then a
 * sidebar page; `#row=<id>` picks a row of one of them. Hidden or unknown targets resolve to nothing.
 */
export function resolveMcpAppPageLink(
  state: McpAppPagesState | null,
  link: string,
  currentPageTool: string,
  hidden: ReadonlyArray<string>,
): McpAppPageLink | undefined {
  if (state?._tag !== "ready") return undefined;
  const fragment = link.indexOf(ROW_FRAGMENT);
  const url = fragment === -1 ? link : link.slice(0, fragment);
  let rowId: string | null = null;
  if (fragment !== -1) {
    try {
      rowId = decodeURIComponent(link.slice(fragment + ROW_FRAGMENT.length));
    } catch {
      return undefined;
    }
  }
  const apps = state.apps.filter((app) => !app.hidden && !hidden.includes(app.id));
  const current = apps.find((app) => app.pages.some((page) => page.pageTool === currentPageTool));
  const ordered =
    current === undefined ? apps : [current, ...apps.filter((app) => app !== current)];
  for (const app of ordered) {
    const wrapped = `ui://${app.id}/${encodeURIComponent(url)}`;
    const matches = app.pages.filter(
      (page) => page.resourceUri === url || page.resourceUri === wrapped,
    );
    if (rowId !== null) {
      const row = app.rows.find(
        (candidate) =>
          candidate.id === rowId && matches.some((page) => page.pageTool === candidate.pageTool),
      );
      if (row !== undefined) return { pageTool: row.pageTool, rowId };
      continue;
    }
    const chosen =
      matches.find((page) => page.pageTool === currentPageTool) ??
      matches.find((page) => page.sidebar) ??
      matches[0];
    if (chosen !== undefined) return { pageTool: chosen.pageTool, rowId: null };
  }
  return undefined;
}
