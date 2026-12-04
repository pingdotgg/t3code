import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsSettings } from "../components/settings/ConnectionsSettings";
import { FleetSettingsPanel } from "../mtalk/FleetSettingsPanel";
import { RemoteFleetPanel } from "../mtalk/RemoteFleetPanel";

function SettingsConnectionsRoute() {
  return (
    <ConnectionsSettings view="environments">
      <RemoteFleetPanel />
      <FleetSettingsPanel />
    </ConnectionsSettings>
  );
}

export const Route = createFileRoute("/_chat/settings/connections")({
  component: SettingsConnectionsRoute,
});
