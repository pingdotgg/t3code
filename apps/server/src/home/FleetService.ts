/**
 * FleetService - runs one Home operation in this environment. Every T3 server has it; other
 * environments receive the same operations over `fleet.invoke`, relayed by the desktop renderer.
 * It acts with the reach of the user's client: any project. Nothing here deletes data.
 *
 * @module FleetService
 */
import {
  CommandId,
  type EnvironmentId,
  type FleetActor,
  type FleetInput,
  type FleetInvokeInput,
  type FleetOperation,
  type FleetResult,
  isHomeLaunchedThreadId,
  ProviderRequestKind,
  MessageId,
  type ProjectId,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import { defaultLaunchBase } from "../mcp/launchWorkspace.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  listItemFromShell,
  providerCapabilities,
  readThreadPage,
  threadManagementFailure,
  threadSettlement,
} from "../mcp/OrchestratorMcpService.ts";
import { normalizeAnswerKeys } from "../mcp/normalizeAnswerKeys.ts";
import { resultFromThread } from "../mcp/ThreadMetadataMcpService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { FleetService } from "./FleetServiceTag.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const DEFAULT_LIST_LIMIT = 50;

export { FleetService };

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const orchestrationError = (error: unknown) =>
  failure(
    "orchestration_error",
    error instanceof Error ? error.message : "The operation could not be completed.",
  );

/**
 * Fails when a launch would run in Home's folder, as its project or an
 * existing worktree. That folder's instructions make any agent there act as
 * Home. Every Home launch path calls this.
 */
export const refuseHomeFolder = Effect.fn("FleetService.refuseHomeFolder")(function* (
  services: {
    readonly projects: ProjectService.ProjectService["Service"];
    readonly folders: ManagedProjectFolders.ManagedProjectFolders["Service"];
  },
  input: {
    readonly projectId: ProjectId;
    readonly workspaceStrategy?: FleetInput<"threads.launch">["workspaceStrategy"];
  },
) {
  const project = yield* services.projects
    .getById(input.projectId)
    .pipe(Effect.mapError(orchestrationError));
  const roots = [
    ...(Option.isSome(project) ? [project.value.workspaceRoot] : []),
    ...(input.workspaceStrategy?.type === "existing_worktree"
      ? [input.workspaceStrategy.worktreePath]
      : []),
  ];
  for (const root of roots) {
    if (yield* services.folders.isInHomeFolder(root)) {
      return yield* failure("invalid_request", "Threads never launch in Home's folder.");
    }
  }
  return Option.getOrUndefined(project);
});

/**
 * One page of `threads.list` over `shells`, already scoped to the input's
 * project and subagent choice: the filters, the cursor, and the list items.
 */
export function listThreadPage(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  input: FleetInput<"threads.list">,
  context: {
    readonly actor: FleetActor;
    /** The environment the shells live in, which their links name. */
    readonly environmentId: EnvironmentId;
    readonly nowMs: number;
  },
): FleetResult<"threads.list"> {
  const { actor, environmentId, nowMs } = context;
  const statuses = input.statuses?.length ? new Set(input.statuses) : null;
  const titleContains = input.titleContains?.toLocaleLowerCase();
  const filtered = shells.filter(
    (thread) =>
      thread.deletedAt === null &&
      (input.launchedThreadId === undefined || thread.id === input.launchedThreadId) &&
      (statuses === null || statuses.has(thread.activityRunStatus ?? thread.status)) &&
      (input.settled === undefined || threadSettlement(thread).settled === input.settled) &&
      (input.snoozed === undefined || isSnoozed(thread, nowMs) === input.snoozed) &&
      (titleContains === undefined || thread.title.toLocaleLowerCase().includes(titleContains)),
  );
  const cursor = input.cursor ?? 0;
  const page = filtered.slice(cursor, cursor + (input.limit ?? DEFAULT_LIST_LIMIT));
  const next = cursor + page.length;
  return {
    projectId: input.allProjects ? null : (input.projectId ?? null),
    currentThreadId: filtered.some((thread) => thread.id === actor.threadId)
      ? actor.threadId
      : null,
    threads: page.map((shell) =>
      listItemFromShell({ environmentId, client: undefined }, shell, nowMs),
    ),
    nextCursor: next < filtered.length ? next : null,
    total: filtered.length,
  };
}

type Handlers = {
  readonly [Op in FleetOperation]: (
    input: FleetInput<Op>,
    actor: FleetActor,
  ) => Effect.Effect<FleetResult<Op>, OrchestratorMcpFailure>;
};

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const crypto = yield* SecureRandom.SecureRandom;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;

  // A retried request with the same clientRequestId maps to the same command
  // for the same target thread; another target gets its own command.
  const commandId = (
    actor: FleetActor,
    operation: string,
    target?: { readonly threadId: ThreadId; readonly clientRequestId?: string | undefined },
  ) =>
    (target?.clientRequestId === undefined
      ? crypto.uuidV4().pipe(Effect.orDie)
      : Effect.succeed(
          `${actor.environmentId}:${actor.threadId}:${target.threadId}:${target.clientRequestId}`,
        )
    ).pipe(Effect.map((key) => CommandId.make(`fleet:${operation}:${key}`)));

  const loadShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.mapError(threadManagementFailure),
      Effect.filterOrFail(
        (shell): shell is NonNullable<typeof shell> => shell !== null && shell.deletedAt === null,
        (_shell) => failure("thread_not_found", `Thread ${threadId} was not found.`),
      ),
    );

  const requireThreadId = (threadId: ThreadId | undefined) =>
    threadId === undefined
      ? Effect.fail(failure("invalid_request", "threadId is required in another environment."))
      : Effect.succeed(threadId);

  const dispatch = (command: OrchestrationV2Command) =>
    threads.dispatch(command).pipe(
      Effect.map((result) => ({ sequence: result.sequence })),
      Effect.mapError(threadManagementFailure),
    );

  const loadRequests = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["runtimeRequests", "turnItems"], {
        turnItemTypes: ["user_input_request", "approval_request"],
      })
      .pipe(Effect.mapError(threadManagementFailure));

  // Forks run where the chat's machine is managed: its cloud host relays them, nothing runs here.
  const hostOnly = () =>
    Effect.fail(
      failure("environment_unavailable", "Parallel forks run only through a cloud chat's host."),
    );

  const handlers: Handlers = {
    "forks.run": hostOnly,
    "forks.status": hostOnly,
    "forks.cancel": hostOnly,

    capabilities: Effect.fn("FleetService.capabilities")(function* (input) {
      const providers = yield* providerRegistry.getProviders;
      const capable = new Set<string>(yield* adapters.list());
      const serverSettings = yield* settings.getSettings.pipe(Effect.mapError(orchestrationError));
      return {
        providers: providerCapabilities({
          providers,
          orchestrationCapableInstanceIds: capable,
          settings: serverSettings,
          inherited: undefined,
          search: input.search,
        }),
      };
    }),

    "projects.list": Effect.fn("FleetService.projects.list")(function* (input) {
      const snapshot = yield* projects.snapshot.pipe(Effect.mapError(orchestrationError));
      const rows = snapshot.projects.filter((project) => project.deletedAt === null);
      const start = input.cursor ?? 0;
      const end = start + (input.limit ?? 20);
      return { projects: rows.slice(start, end), nextCursor: end < rows.length ? end : null };
    }),

    "threads.list": Effect.fn("FleetService.threads.list")(function* (input, actor) {
      // The same default as the regular thread list: subagents unless turned off.
      const includeSubagents = input.includeSubagents !== false;
      const shells =
        input.allProjects || input.projectId === undefined
          ? yield* threads.getShellSnapshot().pipe(
              Effect.mapError(threadManagementFailure),
              Effect.map((snapshot) =>
                snapshot.threads
                  .filter(
                    (thread) =>
                      includeSubagents || thread.lineage.relationshipToParent !== "subagent",
                  )
                  .toSorted(
                    (left, right) =>
                      DateTime.toEpochMillis(right.updatedAt) -
                        DateTime.toEpochMillis(left.updatedAt) || right.id.localeCompare(left.id),
                  ),
              ),
            )
          : yield* threads
              .listProjectThreads({ projectId: input.projectId, includeSubagents })
              .pipe(
                Effect.flatMap((entries) =>
                  entries.length === 0
                    ? Effect.succeed([])
                    : threads
                        .getShellSnapshot({
                          location: "active",
                          threadIds: entries.map(({ id }) => id),
                        })
                        .pipe(
                          Effect.map((snapshot) => {
                            const shellsById = new Map(
                              snapshot.threads.map((shell) => [shell.id, shell]),
                            );
                            return entries.flatMap(({ id }) => shellsById.get(id) ?? []);
                          }),
                        ),
                ),
                Effect.mapError(threadManagementFailure),
              );
      const nowMs = yield* Clock.currentTimeMillis;
      return listThreadPage(shells, input, { actor, environmentId, nowMs });
    }),

    "threads.read": Effect.fn("FleetService.threads.read")(function* (input) {
      const shell = yield* threads
        .getThreadShell(input.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      if (shell === null || shell.deletedAt !== null) {
        return yield* failure("thread_not_found", `Thread ${input.threadId} was not found.`);
      }
      const target = yield* threads
        .getThreadRecords(input.threadId, [
          "runs",
          "providerTurns",
          "runtimeRequests",
          "contextTransfers",
        ])
        .pipe(Effect.mapError(threadManagementFailure));
      return (yield* readThreadPage(
        { environmentId, client: undefined },
        threads,
        target,
        shell,
        target.runs.length,
        input,
      )).result;
    }),

    "threads.launch": Effect.fn("FleetService.threads.launch")(function* (input, actor) {
      // Home picks the id so its watch exists first; no caller may pick another kind of id.
      if (input.threadId !== undefined && !isHomeLaunchedThreadId(input.threadId)) {
        return yield* failure("invalid_request", "A launched thread id must be a Home launch id.");
      }
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      ) {
        return yield* failure(
          "invalid_request",
          "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        );
      }
      const projectId =
        input.scratch === true
          ? (yield* folders.ensureScratchProject.pipe(Effect.mapError(orchestrationError)))
              .projectId
          : input.projectId;
      if (projectId === undefined) {
        return yield* failure("invalid_request", "Pass projectId or scratch:true.");
      }
      const project = yield* refuseHomeFolder(
        { projects, folders },
        { projectId, workspaceStrategy: input.workspaceStrategy },
      );
      const current = yield* settings.getSettings.pipe(Effect.mapError(orchestrationError));
      const modelSelection = input.modelSelection ?? current.defaultModelSelection;
      if (modelSelection === null) {
        return yield* failure(
          "invalid_request",
          "Pass modelSelection; this environment has no default model.",
        );
      }
      const id =
        input.threadId === undefined
          ? yield* commandId(actor, "launch")
          : CommandId.make(`fleet:launch:${input.threadId}`);
      const messageId = MessageId.make(id);
      const strategy = input.workspaceStrategy;
      const workspaceStrategy =
        strategy?.type === "worktree"
          ? {
              ...strategy,
              baseRef:
                strategy.baseRef ??
                (project
                  ? yield* defaultLaunchBase(project.workspaceRoot).pipe(
                      Effect.provideService(GitVcsDriver.GitVcsDriver, git),
                    )
                  : yield* failure("invalid_request", "The project was not found.")),
            }
          : (strategy ?? { type: "root" as const });
      const result = yield* launches
        .launch({
          commandId: id,
          threadId: input.threadId ?? ThreadId.make(id),
          projectId,
          title: input.title,
          titleRenamed: true,
          ...(input.reviewPullRequest === undefined
            ? {}
            : { reviewPullRequest: input.reviewPullRequest }),
          modelSelection,
          runtimeMode: input.runtimeMode ?? current.defaultRuntimeMode,
          interactionMode: input.interactionMode ?? "default",
          workspaceStrategy,
          ...(input.message === undefined
            ? {}
            : {
                initialMessage: {
                  messageId,
                  senderThreadId: actor.threadId,
                  text: input.message,
                  attachments: [],
                },
              }),
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.mapError(orchestrationError));
      const thread = result.projection.thread;
      const run = result.projection.runs.find((candidate) => candidate.userMessageId === messageId);
      return {
        threadId: thread.id,
        link: formatThreadLink({ environmentId, threadId: thread.id }, thread.title),
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      };
    }),

    "threads.send": Effect.fn("FleetService.threads.send")(function* (input, actor) {
      const shell = yield* loadShell(input.threadId);
      const id = yield* commandId(actor, "send", input);
      const messageId = MessageId.make(id);
      const result = yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: id,
          threadId: input.threadId,
          senderThreadId: actor.threadId,
          messageId,
          text: input.message,
          attachments: [],
          mode: input.mode ?? "auto",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.mapError(threadManagementFailure));
      return {
        threadId: input.threadId,
        link: formatThreadLink({ environmentId, threadId: input.threadId }, shell.title),
        messageId,
        runId: result.run.id,
        status: result.run.status,
        delivery: result.delivery,
      };
    }),

    "threads.interrupt": Effect.fn("FleetService.threads.interrupt")(function* (input, actor) {
      const shell = yield* loadShell(input.threadId);
      const result = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          commandId: yield* commandId(actor, "interrupt", input),
          threadId: input.threadId,
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        })
        .pipe(Effect.mapError(threadManagementFailure));
      if (result.type === "no_active_run") {
        return { threadId: input.threadId, runId: null, status: "no_active_run" as const };
      }
      return {
        threadId: input.threadId,
        runId: result.run.id,
        status:
          result.type === "already_terminal" ? result.run.status : ("interrupt_requested" as const),
      };
    }),

    "threads.organize": Effect.fn("FleetService.threads.organize")(function* (input, actor) {
      const threadId = yield* requireThreadId(input.threadId);
      yield* loadShell(threadId);
      const common = { commandId: yield* commandId(actor, "organize"), threadId };
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* failure("invalid_request", "snooze requires snoozedUntil.");
          }
          return yield* dispatch({
            ...common,
            type: "thread.snooze",
            snoozedUntil: input.snoozedUntil,
          });
        case "unsnooze":
        case "unsettle":
          return yield* dispatch({ ...common, type: `thread.${input.action}`, reason: "user" });
        case "mark_unread":
          return yield* dispatch({ ...common, type: "thread.mark-unread" });
        default:
          return yield* dispatch({ ...common, type: `thread.${input.action}` });
      }
    }),

    "threads.rename": Effect.fn("FleetService.threads.rename")(function* (input, actor) {
      yield* loadShell(input.threadId);
      const id = yield* commandId(actor, "rename", input);
      const dispatched = yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: id,
          threadId: input.threadId,
          title: input.title,
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const updated = dispatched.storedEvents.find(
        (stored) => stored.event.type === "thread.metadata-updated",
      );
      if (updated === undefined || updated.event.type !== "thread.metadata-updated") {
        return yield* failure("orchestration_error", "The rename produced no thread state.");
      }
      return resultFromThread({
        action: "rename",
        commandId: id,
        sequence: dispatched.sequence,
        thread: updated.event.payload,
      });
    }),

    "requests.list": Effect.fn("FleetService.requests.list")(function* (input) {
      const threadId = yield* requireThreadId(input.threadId);
      const { runtimeRequests } = yield* loadRequests(threadId);
      const pending = runtimeRequests.filter((request) => request.status === "pending");
      return {
        requestIds: pending
          .filter((request) => request.kind === "user_input")
          .map((request) => request.id),
        approvalRequestIds: pending
          .filter((request) => isApprovalKind(request.kind))
          .map((request) => request.id),
      };
    }),

    "requests.read": Effect.fn("FleetService.requests.read")(function* (input) {
      const threadId = yield* requireThreadId(input.threadId);
      const { runtimeRequests, turnItems } = yield* loadRequests(threadId);
      const request = runtimeRequests.find(
        (candidate) => candidate.id === input.requestId && candidate.status === "pending",
      );
      const item = turnItems.find(
        (candidate) =>
          (candidate.type === "user_input_request" || candidate.type === "approval_request") &&
          candidate.requestId === input.requestId,
      );
      if (request === undefined || item === undefined) {
        return yield* failure("invalid_request", "The pending request was not found.");
      }
      if (item.type === "user_input_request") {
        return {
          requestId: input.requestId,
          kind: "question" as const,
          questions: item.questions,
        };
      }
      if (item.type !== "approval_request") {
        return yield* failure("invalid_request", "The pending request was not found.");
      }
      return {
        requestId: input.requestId,
        kind: "approval" as const,
        questions: [],
        approval: {
          requestKind: item.requestKind,
          prompt: item.prompt ?? null,
          appName: item.appName ?? null,
          options: item.options ?? [],
        },
      };
    }),

    "requests.respond": Effect.fn("FleetService.requests.respond")(function* (input, actor) {
      const threadId = yield* requireThreadId(input.threadId);
      const { runtimeRequests, turnItems } = yield* loadRequests(threadId);
      const request = runtimeRequests.find(
        (candidate) => candidate.id === input.requestId && candidate.status === "pending",
      );
      if (request === undefined) {
        return yield* failure("invalid_request", "The pending request was not found.");
      }
      const isQuestion = request.kind === "user_input";
      // Tool calls and auth refreshes are answered by the runtime, never by a decision.
      if (!isQuestion && !isApprovalKind(request.kind)) {
        return yield* failure(
          "invalid_request",
          "This request does not take an answer or decision.",
        );
      }
      if (isQuestion ? input.answers === undefined : input.decision === undefined) {
        return yield* failure(
          "invalid_request",
          isQuestion ? "A question needs answers." : "An approval needs a decision.",
        );
      }
      const item = turnItems.find(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === input.requestId,
      );
      const answers =
        input.answers && item?.type === "user_input_request"
          ? normalizeAnswerKeys(
              input.answers,
              new Set(item.questions.map((question) => question.id)),
            )
          : input.answers;
      return yield* dispatch({
        type: "runtime-request.respond",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: yield* commandId(actor, "respond"),
        threadId,
        requestId: input.requestId,
        ...(isQuestion ? { answers } : { decision: input.decision }),
      });
    }),
  };

  // Each handler takes its own operation's input; the request union keeps them paired.
  const run = (request: FleetInvokeInput["request"], actor: FleetActor) =>
    (
      handlers[request.op] as (
        input: never,
        actor: FleetActor,
      ) => Effect.Effect<unknown, OrchestratorMcpFailure>
    )(request.input as never, actor);

  return FleetService.of({
    execute: Effect.fn("FleetService.execute")(function* ({ actor, request }) {
      yield* Effect.annotateCurrentSpan("fleet.op", request.op);
      return yield* run(request, actor);
    }),
  });
});

/** Approvals are the provider permission kinds; questions and tool calls are not. */
/** Approval requests take a decision; other provider requests do not. */
const isApprovalKind = Schema.is(ProviderRequestKind);

export const layer = Layer.effect(FleetService, make);
