import { createFileRoute } from "@tanstack/react-router";
import { ContextAgentMemoryPage } from "../components/settings/ContextAgentSettingsPanel";

export const Route = createFileRoute("/_chat/settings/context-agent/memory")({
  component: ContextAgentMemoryPage,
});
