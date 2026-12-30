import { createFileRoute } from "@tanstack/react-router";

import { PromptsSettings } from "../society/PromptsSettings";

export const Route = createFileRoute("/_chat/settings/prompts")({
  component: PromptsSettings,
});
