import { createFileRoute } from "@tanstack/react-router";

import { PluginMainPage } from "../plugins/PluginMainPage";

function PluginMainRoute() {
  const { pluginId } = Route.useParams();
  return <PluginMainPage pluginId={pluginId} />;
}

export const Route = createFileRoute("/_chat/plugins/$pluginId")({
  component: PluginMainRoute,
});
