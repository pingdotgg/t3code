import { createFileRoute } from "@tanstack/react-router";

import { WorkflowsPage } from "../components/workflows/WorkflowsPage";
import { workflowsSearchFromUrl } from "../components/workflows/workflowsSearch.logic";

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: workflowsSearchFromUrl,
  component: WorkflowsPage,
});
