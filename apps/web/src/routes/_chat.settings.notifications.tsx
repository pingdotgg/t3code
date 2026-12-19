import { createFileRoute } from "@tanstack/react-router";

import { NotificationSettings } from "../components/settings/NotificationSettings";

export const Route = createFileRoute("/_chat/settings/notifications")({
  component: NotificationSettings,
});
