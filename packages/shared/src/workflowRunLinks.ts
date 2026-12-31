import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const isEnvironmentId = Schema.is(EnvironmentId);

export interface WorkflowRunLink {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}

/** A relative link to one workflow run, as the web app's `/workflows?env=…&run=…` route spells it. */
export function parseWorkflowRunHref(href: string): WorkflowRunLink | null {
  if (!href.startsWith("/workflows?")) return null;
  const query = href.slice("/workflows?".length).split("#", 1)[0] ?? "";
  const params = new URLSearchParams(query);
  const environmentId = params.get("env")?.trim();
  const runId = params.get("run");
  if (!isEnvironmentId(environmentId) || !runId?.trim()) return null;
  return { environmentId, runId: runId.trim() };
}
