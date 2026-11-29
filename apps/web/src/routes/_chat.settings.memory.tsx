import { createFileRoute } from "@tanstack/react-router";

import { BotMemorySettingsPanel } from "../components/bots/BotMemorySettingsPanel";

export const Route = createFileRoute("/_chat/settings/memory")({
  component: BotMemorySettingsPanel,
});
