import { createFileRoute } from "@tanstack/react-router";

import { ProjectRuntimesSettingsPanel } from "../components/settings/ProjectRuntimesSettings";

export const Route = createFileRoute("/_chat/settings/runtimes")({
  component: ProjectRuntimesSettingsPanel,
});
