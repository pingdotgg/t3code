import { createFileRoute } from "@tanstack/react-router";

import { ModelRouterSettingsPanel } from "../components/settings/ModelRouterSettings";

export const Route = createFileRoute("/_chat/settings/model-router")({
  component: ModelRouterSettingsPanel,
});
