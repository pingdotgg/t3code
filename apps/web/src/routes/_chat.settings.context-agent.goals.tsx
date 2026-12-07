import { createFileRoute } from "@tanstack/react-router";
import { ContextAgentGoalsPage } from "../components/settings/ContextAgentSettingsPanel";

export const Route = createFileRoute("/_chat/settings/context-agent/goals")({
  component: ContextAgentGoalsPage,
});
