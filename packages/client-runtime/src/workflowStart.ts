/* oxlint-disable t3code/no-untranslated-copy -- the fork's Start run copy stays English until its words join the catalogs (FORK.md) */
// Fork: starting a workflow run by hand from a client, shared by web and the phone.
import type { WorkflowSummary } from "@t3tools/contracts";

export type WorkflowStartInput =
  | { readonly ok: true; readonly input: unknown }
  | { readonly ok: false; readonly error: string };

/** A run's payload as typed: nothing is `{}`; anything else must be JSON, which the server checks against the workflow. */
export function parseWorkflowStartInput(text: string): WorkflowStartInput {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, input: {} };
  try {
    return { ok: true, input: JSON.parse(trimmed) as unknown };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return { ok: false, error: `The input isn't valid JSON: ${reason}` };
  }
}

/** Every registered workflow by name: any of them may be started by hand, triggered or not. */
export function startableWorkflows(
  workflows: ReadonlyArray<WorkflowSummary>,
): ReadonlyArray<WorkflowSummary> {
  return [...workflows].sort((left, right) => left.name.localeCompare(right.name));
}

/** What starts it besides a person, in words, for the picker. */
export function workflowStartHint(workflow: WorkflowSummary): string {
  return workflow.triggers.length === 0
    ? "Started by hand"
    : `Also: ${workflow.triggers.join(", ")}`;
}
