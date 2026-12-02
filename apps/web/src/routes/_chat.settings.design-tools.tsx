import { createFileRoute } from "@tanstack/react-router";
import { DesignToolsSettingsPanel } from "../components/settings/DesignToolsSettings";

export const Route = createFileRoute("/_chat/settings/design-tools")({
  component: DesignToolsSettingsPanel,
});
