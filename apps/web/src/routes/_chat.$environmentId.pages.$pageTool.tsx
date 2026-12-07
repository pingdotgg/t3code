import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { McpAppPageView } from "../mcpAppPages/McpAppPageView";

function McpAppPageRouteView() {
  const { environmentId, pageTool } = Route.useParams();
  return <McpAppPageView environmentId={EnvironmentId.make(environmentId)} pageTool={pageTool} />;
}

export const Route = createFileRoute("/_chat/$environmentId/pages/$pageTool")({
  component: McpAppPageRouteView,
});
