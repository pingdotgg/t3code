import { createFileRoute } from "@tanstack/react-router";

import { ControlPlaneSettingsPanel } from "../components/settings/ControlPlaneSettings";

export const Route = createFileRoute("/_chat/settings/control-plane")({
  component: ControlPlaneSettingsPanel,
});
