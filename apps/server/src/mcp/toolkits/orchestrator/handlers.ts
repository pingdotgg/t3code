import {
  OrchestratorMcpFailure,
  type OrchestratorMcpReviewAssignmentInput,
  type OrchestratorMcpReviewRecordsInput,
} from "@t3tools/contracts/orchestratorMcp";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as CommandRunner from "../../../commandRunner/CommandRunner.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkBack from "../../../peer/PeerLinkBack.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as FleetPause from "../../../scheduledTasks/FleetPause.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SharedSettings from "../../../sharedSettings/SharedSettings.ts";
import {
  assertFullAccess,
  readableThread,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { reviewRecordOf } from "../../../orchestration-v2/reviewRecord.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

// Untraced: the service method it calls is the span.
const reviewAssignment = Effect.fnUntraced(function* (input: OrchestratorMcpReviewAssignmentInput) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  return yield* service.reviewAssignment(scope, input);
});

const reviewRecords = Effect.fnUntraced(function* (input: OrchestratorMcpReviewRecordsInput) {
  if (input.branch === undefined && input.head === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Pass branch, head, or both.",
    });
  }
  const context = yield* readCaller();
  const projectId = yield* resolveProjectId(context, input.projectId);
  const tasks = yield* context.threads
    .listReviewRecords({
      projectId,
      branch: input.branch,
      head: input.head,
      limit: input.limit ?? 20,
    })
    .pipe(Effect.mapError(unavailable));
  return { records: tasks.flatMap(reviewRecordOf) };
});

// Optional so a runtime without peer links answers the tool with a refusal instead of failing to start.
const fleetPause = Effect.serviceOption(FleetPause.FleetPause).pipe(
  Effect.flatMap((service) =>
    service._tag === "Some"
      ? Effect.succeed(service.value)
      : Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Fleet pauses are not available in this runtime.",
          }),
        ),
  ),
);

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.delegateTask(scope, input);
    }),
  ),
  task_status: McpToolAccess.actsAsCaller(({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.cancelTask(scope, input);
    }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  t3_command_run: McpToolAccess.actsAsCaller(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_command_run");
        const runner = yield* CommandRunner.CommandRunner;
        return yield* runner.run(caller, input);
      }),
    {
      caller: (caller) =>
        assertFullAccess(
          caller,
          "t3_command_run runs a command without approval, so it needs this thread in Full access and default mode. Run the command in your own shell instead.",
        ),
    },
  ),
  t3_command_receipts: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { targetId } = yield* readableThread(input.threadId);
      const runner = yield* CommandRunner.CommandRunner;
      return { receipts: yield* runner.receipts(targetId, input.limit ?? 20) };
    }),
  ),
  t3_review_records: McpToolAccess.reads(reviewRecords),
  t3_review_assignment: McpToolAccess.either(
    (input) => input.action === "register",
    McpToolAccess.actsAsCaller(reviewAssignment, {
      caller: (caller) =>
        assertFullAccess(
          caller,
          "Registering review material reads files as the T3.CodeShip server, so it needs this thread in Full access and default mode.",
        ),
    }),
    // Revoking only takes access away, so a thread no longer in Full access can still revoke.
    McpToolAccess.actsAsCaller(reviewAssignment),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.startsThreads(
      () => ({}),
      ({ schedule, ...input }) =>
        Effect.gen(function* () {
          if ((input.prompt === undefined && input.promptFile == null) || schedule === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "A new scheduled task needs `prompt` or `promptFile`, and `schedule`.",
            });
          }
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.scheduleTask(scope, { ...input, schedule });
        }),
      // A scheduled run starts long after its caller, with nothing to carry the link.
      { refused: "schedule tasks in this environment" },
    ),
    McpToolAccess.writes(({ scheduledTaskId, ...fields }) =>
      Effect.gen(function* () {
        if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        // Every field the tool takes reaches the update; a hand-kept list dropped new settings.
        return yield* service.updateScheduledTask(scope, { ...fields, scheduledTaskId });
      }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  t3_shared_task_activity: McpToolAccess.reads(({ scheduledTaskId }) =>
    Effect.gen(function* () {
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* tasks.sharedActivity(scheduledTaskId).pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_shared_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.sharedScheduledTasks(scope, input);
    }),
  ),
  t3_claim_scheduled_task_occurrence: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.claimScheduledTaskOccurrence(scope, input);
      }),
    { linkedCallers: "allowed" },
  ),
  t3_fleet_pause: McpToolAccess.writes((input) =>
    fleetPause.pipe(Effect.flatMap((service) => service.handle(input))),
  ),
  t3_fleet_pauses: McpToolAccess.reads((input) =>
    fleetPause.pipe(
      Effect.flatMap((service) => service.pausesFor(input.forEnvironmentId)),
      Effect.map((pauses) => ({ pauses })),
    ),
  ),
  t3_fleet_pause_hold: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked machine can hold a fleet pause here.",
          });
        }
        const tasks = yield* ScheduledTaskService.ScheduledTaskService;
        const held = yield* tasks
          .holdFleetPause(input)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
        return { pauseId: input.pauseId, held: input.held, enabledTasks: held.startableTasks };
      }),
    { linkedCallers: "allowed" },
  ),
  report_scheduled_run: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const scheduledTaskId = yield* service.reportScheduledRun(scope, input);
      return { scheduledTaskId, outcome: input.outcome };
    }),
  ),
  report_scheduled_run_no_work: McpToolAccess.actsAsCaller(({ summary }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const outcome = "no_work";
      const scheduledTaskId = yield* service.reportScheduledRun(scope, { outcome, summary });
      return { scheduledTaskId, outcome };
    }),
  ),
  t3_shared_settings: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const shared = yield* SharedSettings.SharedSettings;
      const versions = yield* shared.servedVersions.pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      );
      return { versions };
    }),
  ),
  delete_scheduled_task: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.deleteScheduledTask(scope, input);
    }),
  ),
  request_secret: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.requestSecret(scope, input);
    }),
  ),
  ask_user: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.askUser(scope, input);
    }),
  ),
  create_threads: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.createThreads(scope, input);
    }),
  ),
  t3_thread_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listThreads(scope, input);
    }),
  ),
  t3_thread_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.readThread(scope, input);
    }),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.sendToThread(scope, input);
        }),
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_environment_links: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const forwarding = yield* PeerForwarding.PeerForwarding;
      return yield* forwarding.links(scope);
    }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const requests = yield* PeerLinkRequests.PeerLinkRequests;
      return yield* requests.request(scope, input);
    }),
  ),
  // The one change to links a fenced link may make: linking back to the environment it
  // signed in from (`McpToolAccess.linksBack`).
  t3_link_back: McpToolAccess.linksBack((input) =>
    Effect.gen(function* () {
      const linkBack = yield* PeerLinkBack.PeerLinkBack;
      return yield* linkBack.accept(input);
    }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.interruptThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer(OrchestratorToolkit, handlers);
