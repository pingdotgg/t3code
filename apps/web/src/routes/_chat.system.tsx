import { createFileRoute } from "@tanstack/react-router";

import { HostMonitorPage } from "../fork/hostMonitor/HostMonitorPage";

export const Route = createFileRoute("/_chat/system")({
  component: HostMonitorPage,
});
