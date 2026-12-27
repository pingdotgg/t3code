import type { IssueAutoFixError } from "@t3tools/contracts/issueAutoFix";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpIssueAutoFixRunsInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as IssueAutoFixService from "../../../issueAutoFix/IssueAutoFixService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLocalPrivilegedCaller } from "../../localPrivilegedCaller.ts";
import { readCaller } from "../../threadAccess.ts";
import { IssueAutoFixToolkit } from "./tools.ts";

const failure = (error: IssueAutoFixError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
const read = Effect.gen(function* () {
  const caller = yield* readCaller();
  const env = yield* ServerEnvironment.ServerEnvironment;
  if ((yield* env.getEnvironmentId) !== caller.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "The credential belongs to another environment.",
    });
  return yield* IssueAutoFixService.IssueAutoFixService;
});
const write = Effect.fn("IssueAutoFixToolkit.write")(function* <E, R>(
  check: Effect.Effect<Effect.Success<ReturnType<typeof readCaller>>, E, R>,
) {
  yield* assertLocalPrivilegedCaller(yield* check, "Changing issue automations");
  return yield* IssueAutoFixService.IssueAutoFixService;
});
type RunsInput = typeof OrchestratorMcpIssueAutoFixRunsInput.Type;
const handlers = {
  t3_issue_autofix_status: McpToolAccess.reads((input) =>
    read.pipe(
      Effect.flatMap((service) => service.peerStatus(input).pipe(Effect.mapError(failure))),
    ),
  ),
  t3_issue_autofix_list: McpToolAccess.reads((input) =>
    read.pipe(Effect.flatMap((service) => service.listRules(input).pipe(Effect.mapError(failure)))),
  ),
  t3_issue_autofix_upsert: McpToolAccess.writesEnvironment((input, check) =>
    write(check).pipe(
      Effect.flatMap((service) => service.upsertRule(input).pipe(Effect.mapError(failure))),
    ),
  ),
  t3_issue_autofix_delete: McpToolAccess.writesEnvironment((input, check) =>
    write(check).pipe(
      Effect.flatMap((service) => service.deleteRule(input).pipe(Effect.mapError(failure))),
    ),
  ),
  t3_issue_autofix_test_match: McpToolAccess.reads((input) =>
    read.pipe(Effect.flatMap((service) => service.testMatch(input).pipe(Effect.mapError(failure)))),
  ),
  t3_issue_autofix_enqueue: McpToolAccess.writesEnvironment((input, check) =>
    write(check).pipe(
      Effect.flatMap((service) => service.enqueueIssues(input).pipe(Effect.mapError(failure))),
    ),
  ),
  t3_issue_autofix_runs: McpToolAccess.either(
    (input: RunsInput) => input.action === undefined || input.action === "list",
    McpToolAccess.reads((input: RunsInput) =>
      read.pipe(
        Effect.flatMap((service) => service.listRuns(input).pipe(Effect.mapError(failure))),
      ),
    ),
    McpToolAccess.writesEnvironment((input: RunsInput, check) =>
      Effect.gen(function* () {
        const service = yield* write(check);
        if (!input.runId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Provide a runId to cancel or retry.",
          });
        const action = input.action === "cancel" ? service.cancelRun : service.retryRun;
        return { runs: [yield* action({ runId: input.runId }).pipe(Effect.mapError(failure))] };
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof IssueAutoFixToolkit.tools>;
export const layer = McpToolAccess.toLayer(IssueAutoFixToolkit, handlers);
