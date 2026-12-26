import { createFileRoute } from "@tanstack/react-router";

import { SidebarSettingsPanel } from "../components/settings/SidebarSettingsPanel";

function SettingsSidebarRoute() {
  return <SidebarSettingsPanel />;
}

export const Route = createFileRoute("/_chat/settings/sidebar")({
  component: SettingsSidebarRoute,
});
