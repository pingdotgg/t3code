import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { TvWorkspace } from "~/components/tv/TvWorkspace";

export const Route = createFileRoute("/tv/$environmentId/$threadId")({ component: TvThreadRoute });

function TvThreadRoute() {
  const { environmentId, threadId } = Route.useParams();
  return (
    <TvWorkspace
      selected={scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId))}
    />
  );
}
