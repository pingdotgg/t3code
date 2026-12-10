import { createFileRoute } from "@tanstack/react-router";
import { useMessages } from "gt-react";

import { botsMessages } from "../bots/messages";
import { SidebarInset } from "../components/ui/sidebar";

function BotConversation() {
  const m = useMessages();
  return (
    <SidebarInset className="min-h-0">
      <h1 className="m-4 text-lg font-semibold">{m(botsMessages.conversation)}</h1>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/bots/$environmentId/$botId")({
  component: BotConversation,
});
