import { createFileRoute } from "@tanstack/react-router";
import { IntegrationsSettingsPanel } from "../components/settings/PersonalSlackSettings";

export const Route = createFileRoute("/_chat/settings/integrations")({
  component: IntegrationsSettingsPanel,
});
