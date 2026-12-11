import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { McpAppPageView } from "../mcpAppPages/McpAppPageView";

function McpAppPageRouteView() {
  const { environmentId, pageTool } = Route.useParams();
  const { row } = Route.useSearch();
  return (
    <McpAppPageView
      environmentId={EnvironmentId.make(environmentId)}
      pageTool={pageTool}
      rowId={row ?? null}
    />
  );
}

export const Route = createFileRoute("/_chat/$environmentId/pages/$pageTool")({
  validateSearch: (search: Record<string, unknown>): { readonly row?: string } =>
    typeof search.row === "string" && search.row !== "" ? { row: search.row } : {},
  component: McpAppPageRouteView,
});
