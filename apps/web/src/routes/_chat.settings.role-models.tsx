import { createFileRoute } from "@tanstack/react-router";

import { RoleModelsSettings } from "../society/RoleModelsSettings";

export const Route = createFileRoute("/_chat/settings/role-models")({
  component: RoleModelsSettings,
});
