import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";

import { TeamsSettings } from "../components/team/TeamsSettings";

function SettingsTeamsRoute() {
  const { environmentId } = Route.useSearch();
  return <TeamsSettings key={environmentId} initialEnvironmentId={environmentId ?? null} />;
}

export const Route = createFileRoute("/_chat/settings/teams")({
  validateSearch: (raw: Record<string, unknown>) =>
    typeof raw.environmentId === "string" && raw.environmentId.trim()
      ? { environmentId: EnvironmentId.make(raw.environmentId) }
      : {},
  component: SettingsTeamsRoute,
});
