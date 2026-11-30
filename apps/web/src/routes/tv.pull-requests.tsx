import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { TvPullRequestsPage } from "~/components/tv/TvPullRequestsPage";

export const Route = createFileRoute("/tv/pull-requests")({
  validateSearch: (
    search,
  ): { selectedUrl?: string; environmentId?: EnvironmentId; projectId?: ProjectId } => ({
    ...(typeof search.selectedUrl === "string"
      ? { selectedUrl: search.selectedUrl.slice(0, 4096) }
      : {}),
    ...(typeof search.environmentId === "string" &&
    typeof search.projectId === "string" &&
    search.environmentId.trim() &&
    search.projectId.trim()
      ? {
          environmentId: EnvironmentId.make(search.environmentId),
          projectId: ProjectId.make(search.projectId),
        }
      : {}),
  }),
  component: TvPage,
});

function TvPage() {
  const { selectedUrl, environmentId, projectId } = Route.useSearch();
  return (
    <TvPullRequestsPage
      key={JSON.stringify([selectedUrl, environmentId, projectId])}
      {...(selectedUrl ? { selectedUrl } : {})}
      {...(environmentId && projectId
        ? {
            selectedProject: { environmentId, projectId },
          }
        : {})}
    />
  );
}
