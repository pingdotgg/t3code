import { graphemePrefix } from "@t3tools/shared/graphemes";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { createFileRoute } from "@tanstack/react-router";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";

const PARAM_MAX = 200;

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  let sliced = value;
  if (value.length > PARAM_MAX) {
    let end = graphemePrefix(value, PARAM_MAX).length;
    // A blank whole-cluster prefix falls back to the code-point cut, so a nonblank explicit env stays explicit.
    if (!value.slice(0, end).trim()) {
      end = splitsSurrogatePair(value, PARAM_MAX) ? PARAM_MAX - 1 : PARAM_MAX;
    }
    sliced = value.slice(0, end);
  }
  return sliced.trim() ? sliced : undefined;
};

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: (raw: Record<string, unknown>): WorkflowsSearch => ({
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: sliceParam(raw.env),
    run: sliceParam(raw.run),
    ...readWorkflowPane(raw.pane, raw.tab),
    ...(raw.view === "queue" ? { view: "queue" as const } : {}),
    ...(raw.view === "queue" && raw.detail === "run" ? { detail: "run" as const } : {}),
    ...(raw.definitions === "all"
      ? { definitions: "all" as const }
      : raw.definitions === true || raw.definitions === "true"
        ? { definitions: true }
        : {}),
    // Kept whole: a cut name would open, and save over, a different file.
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
  }),
  component: WorkflowsPage,
});
