import { isTandemEnabled } from "@t3tools/client-runtime/tandem-settings";
import { createFileRoute, Navigate } from "@tanstack/react-router";

import { TandemSettingsPanel } from "../components/settings/TandemSettingsPanel";
import { useHasTandemEnabledEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/tandem")({
  component: TandemSettingsRoute,
});

function TandemSettingsRoute() {
  const enabled = useHasTandemEnabledEnvironment();
  // A cached config may still say enabled while its environment reconnects, so stay for that.
  const { isReady, environments } = useEnvironments();
  const noneEnabled =
    isReady &&
    environments.every(
      (environment) =>
        environment.serverConfig !== null && !isTandemEnabled(environment.serverConfig),
    );
  if (!enabled && noneEnabled) return <Navigate to="/settings/labs" replace />;
  return <TandemSettingsPanel />;
}
