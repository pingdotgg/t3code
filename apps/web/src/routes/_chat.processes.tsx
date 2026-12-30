import { createFileRoute } from "@tanstack/react-router";

import { ProcessesView } from "../society/ProcessesView";

export const Route = createFileRoute("/_chat/processes")({
  component: ProcessesView,
});
