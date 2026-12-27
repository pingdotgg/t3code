import { createFileRoute } from "@tanstack/react-router";

import { SystemMonitorPage } from "../components/system/SystemMonitorPage";

export const Route = createFileRoute("/_chat/system")({
  validateSearch: (search: Record<string, unknown>) => ({
    ...(typeof search.environmentId === "string" ? { environmentId: search.environmentId } : {}),
    ...(search.tab === "ports" || search.tab === "storage" || search.tab === "overview"
      ? { tab: search.tab }
      : {}),
  }),
  component: SystemMonitorPage,
});
