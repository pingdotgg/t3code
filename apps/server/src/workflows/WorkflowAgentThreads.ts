// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type NodeId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@t3tools/provider-core/server/subagentProjection";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { OrchestratorCommandRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import {
  agentMessageId,
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import { noteReference } from "./runReferences.ts";
import { type IssueAddress, linkedPullRequestReferences, WorkflowForge } from "./WorkflowForge.ts";
import { withoutRoutineSpans } from "@t3tools/shared/observability";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
const ISSUE_LINK_TIMEOUT = Duration.seconds(30);

// A message refused before it was stored says why (such as its length), so the script can fix it.
const isRejected = Schema.is(OrchestratorCommandRejectedError);
const isLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const refusalOf = (cause: unknown): string | undefined =>
  isRejected(cause)
    ? typeof cause.cause === "string"
      ? cause.cause
      : undefined
    : isLaunchError(cause)
      ? refusalOf(cause.cause)
      : undefined;

const failed = (reason: string) => (cause: unknown) =>
  new WorkflowAgentError({
    reason: `${reason}: ${refusalOf(cause) ?? (cause instanceof Error ? cause.message : String(cause))}`,
  });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const linked = yield* WorkflowAgentLinks.make;
  const forge = yield* WorkflowForge;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const scope = yield* Effect.scope;
  // The step records its turn only once `start` returns, so a slow or down tracker must not
  // hold that up or cost the step its agent.
  const showIssue = (issue: IssueAddress | undefined, threadId: string) =>
    issue === undefined
      ? Effect.void
      : forge.issues.read(issue).pipe(
          Effect.flatMap((detail) =>
            threadIssues.link({
              threadId: ThreadId.make(threadId),
              ref: {
                projectId: detail.projectId,
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              },
              url: detail.url,
              displayKey: detail.displayKey,
              title: detail.title,
              source: "agent",
            }),
          ),
          Effect.timeout(ISSUE_LINK_TIMEOUT),
          Effect.catch((error) =>
            Effect.logWarning("Could not link a workflow agent's thread to its issue", {
              threadId,
              cause: error,
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.logWarning("Stopped linking a workflow agent's thread to its issue", {
              threadId,
            }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
  // What the agent opened or linked while it worked is part of what its step touched.
  const noteLinked = (threadId: ThreadId, sinceMillis: number | undefined) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : Effect.forEach(linkedPullRequestReferences(shell, sinceMillis), noteReference, {
              discard: true,
            }),
      ),
      Effect.ignore,
    );
  const here = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** The linked environment a step names, or nothing when it names this one. */
  const elsewhere = (environment: string | undefined) =>
    environment === here ? undefined : environment;

  const projectDefaults = Effect.fn("WorkflowAgentThreads.projectDefaults")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new WorkflowAgentError({ reason: `Project ${projectId} was not found.` });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings")),
    );
    return resolveProjectSettings(current, projectId, project.value).settings;
  });

  const projectIdOf = Effect.fn("WorkflowAgentThreads.projectIdOf")(function* (project: string) {
    if (!isProjectPath(project)) return ProjectId.make(project);
    const found = yield* projects
      .getByWorkspaceRoot(project)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(found)) {
      return yield* new WorkflowAgentError({
        reason: `No project is registered at ${project}.`,
      });
    }
    return found.value.id;
  });

  // Stopping a child holds its queue for a later message. What the parent queued there is cancelled
  // work, so only messages from anyone else stay.
  const cancelQueuedFollowUps = Effect.fn("WorkflowAgentThreads.cancelQueuedFollowUps")(
    function* (input: {
      readonly parentThreadId: ThreadId;
      readonly childThreadId: ThreadId;
      readonly taskId: NodeId;
      readonly commandId: CommandId;
    }) {
      const { parentThreadId, childThreadId, taskId, commandId } = input;
      const { runs } = yield* threads.getThreadRecords(childThreadId, ["runs"], {
        runStatuses: ["queued"],
      });
      if (runs.length === 0) return;
      const { messages, turnItems } = yield* threads.getThreadRecords(
        childThreadId,
        ["messages", "turnItems"],
        {
          messageRoles: ["user"],
          messageIds: runs.map((run) => run.userMessageId),
          turnItemTypes: ["user_input_request"],
          turnItemStatuses: ["completed"],
        },
      );
      // An answer's message has no sender, only its question says who gave it.
      const sent = new Set<string>([
        ...messages.flatMap((message) =>
          message.senderThreadId === parentThreadId ? [message.id] : [],
        ),
        ...turnItems.flatMap((item) =>
          item.type === "user_input_request" &&
          item.answeredBy?.threadId === parentThreadId &&
          (item.answeredBy.environmentId ?? here) === here
            ? [`async-answer:${item.requestId}`]
            : [],
        ),
      ]);
      for (const run of runs) {
        if (run.delegatedTaskId !== taskId && !sent.has(run.userMessageId)) continue;
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`${commandId}:${run.id}`),
          threadId: childThreadId,
          runId: run.id,
        });
      }
    },
  );

  // Someone else can work in the same thread, so only what follows from the step's turn is stopped:
  // the turns its tasks woke, and the tasks any of these started.
  const stopDelegatedWork = Effect.fn("WorkflowAgentThreads.stopDelegatedWork")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly turnId: RunId;
    readonly commandId: CommandId;
    readonly reason: string;
  }) {
    const { projectId, threadId, reason } = input;
    const readOwnRuns = Effect.fnUntraced(function* () {
      const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
      const turn = runs.find((run) => run.id === input.turnId);
      if (turn === undefined) return [];
      const later = runs
        .filter((run) => run.ordinal > turn.ordinal)
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const { messages } =
        later.length === 0
          ? { messages: [] }
          : yield* threads.getThreadRecords(threadId, ["messages"], {
              messageRoles: ["user"],
              messageRunIds: later.map((run) => run.id),
            });
      const own = new Map([[turn.id, turn]]);
      for (const run of later) {
        const sources = [
          run.restartContinuationOfRunId,
          ...messages.flatMap((message) =>
            message.runId === run.id
              ? [message.delegatedCompletion?.parentRunId, message.notification?.sourceRunId]
              : [],
          ),
        ];
        if (sources.some((source) => source !== undefined && own.has(source))) own.set(run.id, run);
      }
      return [...own.values()];
    });
    const interrupted = new Set([input.turnId]);
    const stoppedTasks = new Set<string>();
    // A result can wake the thread until its delivery is disposed, and a woken turn can delegate
    // again, so this looks again until it finds nothing new.
    while (true) {
      // Tasks are read first: once a wake has taken a task's result, the later read finds its run.
      const { subagents } = yield* threads.getThreadRecords(threadId, ["subagents"]);
      const runs = yield* readOwnRuns();
      const ownRunIds = new Set(runs.map((run) => run.id));
      const newRuns = runs.filter((run) => !interrupted.has(run.id));
      const newTasks = subagents.filter(
        (task) =>
          task.origin === "app_owned" &&
          task.runId !== null &&
          ownRunIds.has(task.runId) &&
          !stoppedTasks.has(task.id) &&
          (isOrchestrationV2WorkActive(task.status) ||
            task.completionDelivery?.state === "pending" ||
            task.completionDelivery?.state === "claimed"),
      );
      if (newRuns.length === 0 && newTasks.length === 0) return;
      for (const task of newTasks) {
        yield* threads.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make(`${input.commandId}:${task.id}:dispose`),
          parentThreadId: threadId,
          taskId: task.id,
        });
      }
      for (const run of newRuns) {
        interrupted.add(run.id);
        const stop = { projectId, threadId, runId: run.id, reason };
        const stopped = yield* threads.interruptThread({
          ...stop,
          commandId: CommandId.make(`${input.commandId}:${run.id}`),
        });
        // A turn that ended, even just now, can still be owed a restart.
        if (stopped.type === "already_terminal") {
          yield* threads.interruptThread({
            ...stop,
            commandId: CommandId.make(`${input.commandId}:${run.id}:restart`),
            followRestart: true,
          });
        }
      }
      for (const task of newTasks) {
        stoppedTasks.add(task.id);
        if (!isOrchestrationV2WorkActive(task.status)) continue;
        const commandId = CommandId.make(`${input.commandId}:${task.id}`);
        const childThreadId = task.childThreadId;
        if (childThreadId !== null) {
          yield* threads.cancelDelegatedTask({
            parentThreadId: threadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId,
              threadId: childThreadId,
              stopDelegatedTasks: false,
              reason,
            },
            stopDescendants: (remoteDispatch) =>
              threads.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
              }),
          });
          yield* cancelQueuedFollowUps({
            parentThreadId: threadId,
            childThreadId,
            taskId: task.id,
            commandId,
          });
        } else if (task.remoteChild !== undefined) {
          yield* threads.dispatch({
            type: "delegated_task.remote.complete",
            commandId,
            parentThreadId: threadId,
            taskId: task.id,
            status: "interrupted",
            result: `Stopped: ${reason}`,
          });
        }
      }
    }
  });

  const agents = WorkflowAgents.of({
    start: Effect.fn("WorkflowAgentThreads.start")(function* (input) {
      const id = agentMessageId(input.key);
      const environment = elsewhere(input.environment);
      if (environment !== undefined) return yield* linked.start(input, environment, id, here);
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const outputSchema =
        input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };

      if (input.thread !== undefined) {
        if (input.launch !== undefined) return yield* launchOnContinue;
        const threadId = ThreadId.make(input.thread);
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread to continue")));
        if (shell === null || shell.deletedAt !== null) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${input.thread} no longer exists, so it cannot be continued.`,
          });
        }
        const sent = yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            text: input.prompt,
            attachments: [],
            mode: "queue",
            ...outputSchema,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.mapError(failed("Could not send to the thread")));
        yield* showIssue(input.issue, threadId);
        return { threadId, turnId: sent.run.id };
      }

      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
        });
      }
      const projectId = yield* projectIdOf(input.project);
      const defaults = yield* projectDefaults(projectId);
      const models = { settings: defaults, providers: yield* providers.getProviders };
      const modelSelection: ModelSelection | undefined =
        input.model === undefined
          ? (resolveNewThreadModelSelection({
              defaultSelection: replaceHiddenModel(
                models,
                projectId,
                defaults.defaultModelSelection,
              ),
              fallbackSelection: replaceHiddenModel(
                models,
                projectId,
                defaults.fallbackModelSelection,
              ),
              ...models,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection ?? undefined)
          : {
              instanceId: ProviderInstanceId.make(input.model.instanceId),
              model: input.model.model,
              ...(input.model.options === undefined ? {} : { options: input.model.options }),
            };
      if (modelSelection === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Project ${input.project} has no default model. Give the agent step a \`model\`.`,
        });
      }
      const launched = yield* launches
        .launch({
          commandId,
          threadId: ThreadId.make(id),
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode: input.launch?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: input.launch?.interactionMode ?? "default",
          workspaceStrategy: input.launch?.workspace ?? { type: "root" },
          initialMessage: { messageId, text: input.prompt, attachments: [], ...outputSchema },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId: here, ...input.origin },
        })
        .pipe(Effect.mapError(failed("Could not start the thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${launched.threadId} started without a turn for its first message.`,
        });
      }
      yield* showIssue(input.issue, launched.threadId);
      return { threadId: launched.threadId, turnId: run.id };
    }),
    result: Effect.fn("WorkflowAgentThreads.result")(function* (turn, options) {
      const environment = elsewhere(turn.environment);
      if (environment !== undefined) return yield* linked.result(turn, environment, options);
      const threadId = ThreadId.make(turn.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${turn.threadId} no longer exists.`,
        });
      }
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let quietSince = -1;
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId,
            runId: turn.turnId as RunId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn")));
        let run = waited.run;
        if (waited.timedOut || run === null) continue;
        // The agent may have ended its turn to wait for something that will wake it.
        const quiet = options?.quiet;
        const owes = (candidate: NonNullable<typeof waited.run>) =>
          candidate.status === "completed" &&
          candidate.outputSchema !== undefined &&
          candidate.output === undefined;
        while (owes(run)) {
          if (quiet === undefined) break;
          const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: run.id,
              untilOutput: true,
              timeoutMs: Duration.toMillis(quiet),
            })
            .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
          if (owed.run === null) break;
          run = owed.run;
          if (!owed.timedOut) continue;
          // Quiet is counted from the thread's last turn, so one under way is waited out first.
          const latest = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
          if (latest.run === null || latest.run.id === run.id) break;
          if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
          quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
        }
        yield* noteLinked(threadId, turn.startedAt);
        if (run.status !== "completed") {
          // Interrupted or cancelled is someone stopping it; the rest is the turn dying.
          const ending = run.status === "failed" ? ("failed" as const) : ("stopped" as const);
          const records = yield* threads
            .getThreadRecords(threadId, ["turnItems"], {
              turnItemRunId: run.id,
              turnItemTypes: ["error"],
            })
            .pipe(Effect.mapError(failed("Could not read the turn's failure")), Effect.result);
          if (Result.isFailure(records)) {
            // A stopped turn only needs the detail for display. A failed turn needs it to decide
            // whether to start another turn.
            if (ending === "stopped") return { ending, detail: run.status, reply: "" };
            return { ending: "unreadable" as const, detail: records.failure.reason, reply: "" };
          }
          const items = records.success.turnItems;
          const error = items.findLast((item) => item.type === "error")?.failure.message;
          const limited = latestRootProviderFailure(run, items)?.class === "usage_limit";
          return {
            ending,
            detail: error ? `${run.status}: ${error}` : run.status,
            reply: "",
            ...(limited ? { usageLimited: true } : {}),
          };
        }
        const records = yield* threads
          .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [run.id],
            turnItemRunId: run.id,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
          })
          .pipe(Effect.mapError(failed("Could not read the turn's reply")));
        return {
          ending: "completed" as const,
          detail: "",
          reply: subagentResultForRun(records, run).text,
          ...(run.output === undefined ? {} : { output: run.output.value }),
        };
      }
    }),
    interrupt: Effect.fn("WorkflowAgentThreads.interrupt")(function* (target, options) {
      const environment = elsewhere(target.environment);
      if (environment !== undefined)
        return yield* linked.interrupt(target.threadId, environment, target.turnId, options);
      const thread = target.threadId;
      const threadId = ThreadId.make(thread);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) return "ended" as const;
      const commandId = CommandId.make(
        `workflow:interrupt:${thread}:${target.turnId ?? ""}:${yield* Clock.currentTimeMillis}`,
      );
      const reason = options?.reason ?? "Its workflow run was cancelled";
      const stopped = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId,
          reason,
          ...(target.turnId === undefined
            ? {}
            : { runId: target.turnId as RunId, followRestart: true }),
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      if (options?.delegatedTasks === true && target.turnId !== undefined) {
        yield* stopDelegatedWork({
          projectId: shell.projectId,
          threadId,
          turnId: target.turnId as RunId,
          commandId,
          reason,
        }).pipe(Effect.mapError(failed("Could not stop the turn's delegated tasks")));
      }
      return stopped.type === "interrupt_requested" ? ("stopped" as const) : ("ended" as const);
    }),
  });
  // Thread launches and sends are user work, not engine bookkeeping, so they are never sampled.
  return WorkflowAgents.of({
    start: Effect.fnUntraced(function* (input) {
      return yield* withoutRoutineSpans(agents.start(input));
    }),
    result: Effect.fnUntraced(function* (turn, options) {
      return yield* withoutRoutineSpans(agents.result(turn, options));
    }),
    interrupt: Effect.fnUntraced(function* (target, options) {
      return yield* withoutRoutineSpans(agents.interrupt(target, options));
    }),
  });
});

export const layer = Layer.effect(WorkflowAgents, make);
