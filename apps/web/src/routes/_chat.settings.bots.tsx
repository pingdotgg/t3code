import { createFileRoute } from "@tanstack/react-router";
import { useMessages } from "gt-react";

import { botsMessages } from "../bots/messages";
import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";

function BotSettings() {
  const m = useMessages();
  return (
    <SettingsPageContainer>
      <SettingsSection title={m(botsMessages.templates)}>
        <div data-bot-templates />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/bots")({
  component: BotSettings,
});
