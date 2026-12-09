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

const PARAM_MAX = 200;
const paramGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const sliceParam = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  let sliced = value;
  if (value.length > PARAM_MAX) {
    let end = 0;
    for (const { index, segment } of paramGraphemes.segment(value)) {
      if (index + segment.length > PARAM_MAX) break;
      end = index + segment.length;
    }
    if (end === 0) {
      end = splitsSurrogatePair(value, PARAM_MAX) ? PARAM_MAX - 1 : PARAM_MAX;
    }
    sliced = value.slice(0, end);
  }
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
