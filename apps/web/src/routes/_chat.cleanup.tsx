import { createFileRoute } from "@tanstack/react-router";

import { SmartCleanupPage } from "../components/smartCleanup/SmartCleanupPage";

export const Route = createFileRoute("/_chat/cleanup")({
  component: SmartCleanupPage,
});
