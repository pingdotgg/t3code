import { createFileRoute } from "@tanstack/react-router";

import { ProjectCoordinatorHubPage } from "../components/coordinator/ProjectCoordinatorHubPage";

function CoordinatorHubRouteView() {
  const { projectKey } = Route.useParams();
  return <ProjectCoordinatorHubPage projectKey={projectKey} />;
}

export const Route = createFileRoute("/_chat/coordinator/$projectKey")({
  component: CoordinatorHubRouteView,
});
