import type { McpAppPagesState } from "@t3tools/contracts";

/**
 * The page a `ui://` link from an app opens: one whose advertised resource is the link itself, or
 * the link as Executor wraps an app's own URI (`ui://<slug>/<encodeURIComponent(uri)>`). Several
 * pages can share a resource: the current page wins, then the app's first sidebar page.
 * Hidden and unknown pages resolve to nothing.
 */
export function resolveMcpAppPageLink(
  state: McpAppPagesState | null,
  url: string,
  currentPageTool: string,
  hidden: ReadonlyArray<string>,
): string | undefined {
  if (state?._tag !== "ready") return undefined;
  const apps = state.apps.filter((app) => !app.hidden && !hidden.includes(app.id));
  const current = apps.find((app) => app.pages.some((page) => page.pageTool === currentPageTool));
  const ordered =
    current === undefined ? apps : [current, ...apps.filter((app) => app !== current)];
  for (const app of ordered) {
    const wrapped = `ui://${app.id}/${encodeURIComponent(url)}`;
    const matches = app.pages.filter(
      (page) => page.resourceUri === url || page.resourceUri === wrapped,
    );
    const chosen =
      matches.find((page) => page.pageTool === currentPageTool) ??
      matches.find((page) => page.sidebar) ??
      matches[0];
    if (chosen !== undefined) return chosen.pageTool;
  }
  return undefined;
}
