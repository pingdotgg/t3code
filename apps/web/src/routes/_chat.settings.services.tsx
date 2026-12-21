import { createFileRoute } from "@tanstack/react-router";

import { ServicesSettings } from "../components/settings/ServicesSettings";

export const Route = createFileRoute("/_chat/settings/services")({
  component: ServicesSettings,
});
