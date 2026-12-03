import { createFileRoute } from "@tanstack/react-router";

import { PlanaMcpAppPage } from "../plana/PlanaMcpAppPage";

function PlanaPageRouteView() {
  const { slug } = Route.useParams();
  return <PlanaMcpAppPage slug={slug} />;
}

export const Route = createFileRoute("/_chat/pages/$slug")({
  component: PlanaPageRouteView,
});
