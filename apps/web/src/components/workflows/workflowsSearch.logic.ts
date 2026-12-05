import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { readWorkflowPane, type WorkflowPaneState } from "./workflowPane.logic";

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** Show the definition files instead of the runs: all of them, or `file` in the editor. */
  readonly definitions?: boolean;
  readonly file?: string | undefined;
  /** Only what needs you, worked through as a queue, instead of every run. */
  readonly view?: "queue";
  /** The picked question's run shows in place of the question. */
  readonly detail?: "run";
}

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  const sliced = value.slice(0, splitsSurrogatePair(value, 200) ? 199 : 200);
  return sliced.trim() ? sliced : undefined;
};

export function workflowsSearchFromUrl(raw: Record<string, unknown>): WorkflowsSearch {
  return {
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: sliceParam(raw.env),
    run: sliceParam(raw.run),
    ...readWorkflowPane(raw.pane, raw.tab),
    ...(raw.view === "queue" ? { view: "queue" as const } : {}),
    ...(raw.view === "queue" && raw.detail === "run" ? { detail: "run" as const } : {}),
    ...(raw.definitions === true || raw.definitions === "true" ? { definitions: true } : {}),
    // Kept whole: a cut name would open, and save over, a different file.
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
  };
}
