import { createFileRoute } from "@tanstack/react-router";

import { PluginPage } from "../components/plugins/PluginPage";

export const Route = createFileRoute("/_chat/plugins/$environmentId/$pluginId/$panelId")({
  component: PluginPageRoute,
});

function PluginPageRoute() {
  const { environmentId, pluginId, panelId } = Route.useParams();
  return <PluginPage environmentId={environmentId} pluginId={pluginId} panelId={panelId} />;
}
