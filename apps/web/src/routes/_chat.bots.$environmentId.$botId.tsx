import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createFileRoute } from "@tanstack/react-router";

import { BotHubPage } from "../components/bots/BotHubPage";
import {
  parseBotDrawerSection,
  parseBotHubChat,
  type BotDrawerSection,
} from "../components/bots/botPresentation";

export const Route = createFileRoute("/_chat/bots/$environmentId/$botId")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { readonly tab?: BotDrawerSection; readonly chat?: string } => {
    const tab = parseBotDrawerSection(search.tab);
    const chat = parseBotHubChat(search.chat);
    return { ...(tab === null ? {} : { tab }), ...(chat === null ? {} : { chat }) };
  },
  component: BotHubRouteComponent,
});

function BotHubRouteComponent() {
  const { environmentId, botId } = Route.useParams();
  const { tab, chat } = Route.useSearch();
  return (
    <BotHubPage
      environmentId={environmentId as EnvironmentId}
      botId={botId as BotId}
      drawerSection={parseBotDrawerSection(tab)}
      chat={chat}
    />
  );
}
