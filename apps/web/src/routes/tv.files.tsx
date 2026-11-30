import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { TvFilesWorkbench } from "~/components/tv/TvFilesWorkbench";

export const Route = createFileRoute("/tv/files")({
  validateSearch: (search: Record<string, unknown>) => ({
    tvEnvironmentId:
      typeof search.tvEnvironmentId === "string" ? search.tvEnvironmentId : undefined,
    tvThreadId: typeof search.tvThreadId === "string" ? search.tvThreadId : undefined,
    tvProjectId: typeof search.tvProjectId === "string" ? search.tvProjectId : undefined,
  }),
  component: TvFilesRoute,
});

function TvFilesRoute() {
  const {
    tvEnvironmentId: environmentId,
    tvThreadId: threadId,
    tvProjectId: projectId,
  } = Route.useSearch();
  return (
    <TvFilesWorkbench
      thread={
        environmentId && threadId
          ? { environmentId: EnvironmentId.make(environmentId), threadId: ThreadId.make(threadId) }
          : null
      }
      projectId={projectId ? ProjectId.make(projectId) : null}
    />
  );
}
