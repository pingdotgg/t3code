import { createFileRoute } from "@tanstack/react-router";

import { MessagingSettingsPanel } from "../components/settings/TeamRelaySettings";

export const Route = createFileRoute("/_chat/settings/ping")({
  component: MessagingSettingsPanel,
});
