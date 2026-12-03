import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";
import { FleetSettingsPanel } from "../mtalk/FleetSettingsPanel";

function SettingsConnectionsRoute() {
  return (
    <>
      <ConnectionsSettings view="environments" />
      <FleetSettingsPanel />
    </>
  );
}

export const Route = createFileRoute("/_chat/settings/connections")({
  component: SettingsConnectionsRoute,
});
