import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { SwarmPage } from "../components/swarm/SwarmPage";
import { usePrimaryEnvironmentId } from "../state/environments";

export const Route = createFileRoute("/_chat/swarms/$swarmId")({
  validateSearch: (raw: Record<string, unknown>) => ({
    env: typeof raw.env === "string" && raw.env.trim() ? raw.env : undefined,
  }),
  component: SwarmRoute,
});

function SwarmRoute() {
  const { swarmId } = Route.useParams();
  const { env } = Route.useSearch();
  const primary = usePrimaryEnvironmentId();
  const environmentId = env ? EnvironmentId.make(env) : primary;
  return (
    <SwarmPage
      key={JSON.stringify([environmentId, swarmId])}
      environmentId={environmentId}
      swarmId={swarmId}
    />
  );
}
