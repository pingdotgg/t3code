import { createFileRoute } from "@tanstack/react-router";

import { BotServicesSettingsPanel } from "../components/bots/BotServicesSettingsPanel";

export const Route = createFileRoute("/_chat/settings/bot-services")({
  component: BotServicesSettingsPanel,
});
