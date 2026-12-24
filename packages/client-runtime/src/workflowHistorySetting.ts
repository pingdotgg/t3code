import { MAX_WORKFLOW_SKIPPED_RUNS_KEPT } from "@t3tools/contracts/settings";
import { type M, msg } from "gt-i18n";

/** The counts the mobile menus offer; "Other" takes any the server accepts. */
export const WORKFLOW_SKIPPED_RUNS_CHOICES = [0, 100, 500, 1_000] as const;

/** A typed count in the accepted range, or null when it isn't a whole number. */
export function parseWorkflowSkippedRunsKept(text: string): number | null {
  const count = Number(text.trim());
  if (text.trim() === "" || !Number.isInteger(count)) return null;
  return Math.min(MAX_WORKFLOW_SKIPPED_RUNS_KEPT, Math.max(0, count));
}

/** Asked before keeping fewer, which deletes the runs past the new count. */
export function skippedRunsConfirmation(
  count: number,
  environments: ReadonlyArray<string>,
  resolve: M,
) {
  return {
    title: resolve(msg("Keep fewer skipped runs?")),
    message: resolve(
      msg`Each workflow on ${{ environments: environments.join(", ") }} keeps its last ${{ count }}. Older skipped runs are deleted.`,
    ),
    confirmText: resolve(msg({ context: "verb, confirms deleting old runs" })`Delete`),
  };
}
