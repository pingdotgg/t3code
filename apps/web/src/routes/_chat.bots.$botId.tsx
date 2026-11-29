import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { BotWorkspaceView, type BotWorkspaceSearch } from "../components/bots/BotWorkspaceView";
import { parseBotWorkspaceTab } from "../components/bots/botUiHelpers";

const sliceParam = (value: string) => value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);

export const Route = createFileRoute("/_chat/bots/$botId")({
  validateSearch: (raw: Record<string, unknown>): BotWorkspaceSearch => ({
    ...(typeof raw.env === "string" && raw.env ? { env: sliceParam(raw.env) } : {}),
    ...(typeof raw.tab === "string" && raw.tab ? { tab: parseBotWorkspaceTab(raw.tab) } : {}),
    ...(typeof raw.thread === "string" && raw.thread ? { thread: sliceParam(raw.thread) } : {}),
  }),
  component: BotWorkspaceView,
});
