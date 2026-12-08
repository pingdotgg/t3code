import { WorkstreamSettings } from "../mtalk/workstreams/Settings";
import { createFileRoute } from "@tanstack/react-router";

import { GeneralSettingsPanel } from "../components/settings/SettingsPanels";

function SettingsGeneralRoute() {
  return (
    <>
      <WorkstreamSettings />
      <GeneralSettingsPanel />
    </>
  );
}

export const Route = createFileRoute("/_chat/settings/general")({
  component: SettingsGeneralRoute,
});
