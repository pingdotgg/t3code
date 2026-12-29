import { createFileRoute } from "@tanstack/react-router";

import { AllThreadsPage } from "../components/hub/AllThreadsPage";

export const Route = createFileRoute("/_chat/all-threads")({
  component: AllThreadsPage,
});
