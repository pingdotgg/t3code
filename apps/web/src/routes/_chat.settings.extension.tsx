import { createFileRoute } from "@tanstack/react-router";

import { ExtensionSettingsPage } from "../extensions/ExtensionSettings";

export const Route = createFileRoute("/_chat/settings/extension")({
  component: ExtensionSettingsPage,
});
