import { createFileRoute, Navigate } from "@tanstack/react-router";

import { ComputerSettingsPanel } from "../components/settings/ComputerSettingsPanel";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { useAnyComputerUse } from "../state/computer";
import { useEnvironments } from "../state/environments";

export const Route = createFileRoute("/_chat/settings/computer")({
  component: ComputerSettingsRoute,
});

/** Computer Use is turned on in Labs, so while no environment has it on this page leads there. */
function ComputerSettingsRoute() {
  const enabled = useAnyComputerUse();
  const { isReady, environments } = useEnvironments();
  if (enabled) return <ComputerSettingsPanel />;
  // Settings arrive with the connection, so a page opened directly waits for machines on their way.
  const loading =
    !isReady ||
    environments.some(
      ({ connection, serverConfig }) =>
        serverConfig === null &&
        (connection.phase === "connecting" || connection.phase === "reconnecting"),
    );
  if (loading) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }
  return <Navigate to="/settings/labs" hash="computer-use" replace />;
}
