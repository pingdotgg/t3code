import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";

const isEnvironmentId = Schema.is(EnvironmentId);

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  const sliced = value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);
  return sliced.trim() ? sliced : undefined;
};

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: (raw: Record<string, unknown>): WorkflowsSearch => ({
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: isEnvironmentId(raw.env) ? raw.env : undefined,
    run: sliceParam(raw.run),
    ...readWorkflowPane(raw.pane, raw.tab),
    ...(raw.view === "queue" ? { view: "queue" as const } : {}),
    ...(raw.view === "queue" && raw.detail === "run" ? { detail: "run" as const } : {}),
    ...(raw.definitions === true || raw.definitions === "true" ? { definitions: true } : {}),
    // Kept whole: a cut name would open, and save over, a different file.
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
  }),
  component: WorkflowsPage,
});
