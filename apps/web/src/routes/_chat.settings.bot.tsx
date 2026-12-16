import { createFileRoute } from "@tanstack/react-router";

import { BotSettingsPanel } from "../components/settings/BotAgentSettingsSection";

export const Route = createFileRoute("/_chat/settings/bot")({
  component: BotSettingsRoute,
});

function BotSettingsRoute() {
  return <BotSettingsPanel />;
}
