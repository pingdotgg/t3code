import { monitorTab } from "@t3tools/client-runtime/system-monitor";
import { createFileRoute } from "@tanstack/react-router";

import { SystemMonitorPage } from "../components/system/SystemMonitorPage";

export const Route = createFileRoute("/_chat/system")({
  validateSearch: (search: Record<string, unknown>) => {
    const tab = monitorTab(search.tab);
    return {
      ...(typeof search.environmentId === "string" ? { environmentId: search.environmentId } : {}),
      ...(tab ? { tab } : {}),
    };
  },
  component: SystemMonitorPage,
});
