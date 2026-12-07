import { createFileRoute } from "@tanstack/react-router";
import { ContextAgentImprovementsPage } from "../components/settings/ContextAgentSettingsPanel";

export const Route = createFileRoute("/_chat/settings/context-agent/improvements")({
  component: ContextAgentImprovementsPage,
});
