import {
  OrchestratorMcpFailure,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as IssueLaunchService from "../issue/IssueLaunchService.ts";
import { resolveIssueTarget } from "./toolkits/issues/issueTarget.ts";
import type { IssueTargetInput } from "./toolkits/issues/tools.ts";

/**
 * The issue an agent starts work from, read on the environment that runs the work. `fallback`
 * reads a key without its own `projectId`, and is where the work runs when no project is bound to
 * the issue's scope.
 */
export const prepareMcpIssueLaunch = Effect.fn("mcp.prepareIssueLaunch")(
  function* (target: IssueTargetInput, fallback: ProjectId | undefined) {
    const resolved = yield* resolveIssueTarget(target, Effect.succeed(fallback));
    const launches = yield* IssueLaunchService.IssueLaunchService;
    return yield* launches.prepare({
      ref: {
        projectId: resolved.projectId,
        tracker: resolved.tracker,
        host: resolved.host,
        scope: resolved.scope,
        key: resolved.key,
      },
      projectId: fallback,
    });
  },
  Effect.mapError(
    (error) =>
      new OrchestratorMcpFailure({
        code:
          error._tag === "McpCapabilityUnavailableError"
            ? "capability_denied"
            : error._tag === "IssueProjectRequiredError"
              ? "target_required"
              : "invalid_request",
        message: error._tag === "IssueOperationError" ? error.detail : error.message,
      }),
  ),
);

const INSTRUCTIONS_HEADING = "\n\n## Instructions\n\n";
const ISSUE_CLIPPED_NOTE = "\n\n[The rest of this issue was left out to fit the instructions.]";

/** A pipeline's input from an issue: the issue, then the agent's instructions, within the limit. */
export function issuePipelineInput(
  plan: IssueLaunchService.IssueLaunchPlan,
  prompt: string | undefined,
): string {
  const ask = prompt?.trim() ?? "";
  if (ask.length === 0) return plan.markdown;
  const suffix = `${INSTRUCTIONS_HEADING}${ask}`;
  const room = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - suffix.length;
  const issue =
    plan.markdown.length <= room
      ? plan.markdown
      : `${plan.markdown.slice(0, Math.max(0, room - ISSUE_CLIPPED_NOTE.length))}${ISSUE_CLIPPED_NOTE}`;
  return `${issue}${suffix}`;
}
