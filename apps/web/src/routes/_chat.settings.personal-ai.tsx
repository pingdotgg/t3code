import { createFileRoute } from "@tanstack/react-router";

import { PersonalAiSettingsPage } from "../lanGroup/ai/PersonalAiSettingsPage";

export const Route = createFileRoute("/_chat/settings/personal-ai")({
  component: PersonalAiSettingsPage,
});
