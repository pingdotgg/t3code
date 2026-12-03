import { createFileRoute } from "@tanstack/react-router";

import { PlanaPolicyAdminPage } from "../plana/PlanaPolicyAdminPage";

export const Route = createFileRoute("/_chat/settings/organization")({
  component: PlanaPolicyAdminPage,
});
