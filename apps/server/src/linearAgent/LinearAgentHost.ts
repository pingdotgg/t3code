/**
 * The seam between the Linear agent and the rest of the server. The session handler and the
 * mirror talk to this interface only, so tests replace it with a fake; the live layer is built
 * from the real launch, pipeline, thread and policy services.
 */
import {
  clampManagedRuntimeMode,
  CommandId,
  MessageId,
  PipelineId,
  PipelineRunId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  IssueTrackerKind,
  issueTrackerBindingScopes,
  type IssueDetail,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type PipelineRun,
  type ProviderApprovalDecision,
  type RuntimeMode,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IssueLaunchService from "../issue/IssueLaunchService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as PipelineService from "../pipelines/PipelineService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import { policyBlock } from "./LinearAgentService.ts";
import { MIRRORED_ITEM_TYPES } from "./threadMirror.ts";

export class LinearAgentHostError extends Schema.TaggedError<LinearAgentHostError>()(
  "LinearAgentHostError",
  { message: Schema.String },
) {}

export interface HostLaunchRequest {
  /** Makes the launch idempotent: a redelivered webhook resumes the same thread or run. */
  readonly sessionId: string;
  readonly projectId: string;
  readonly issue: {
    readonly identifier: string;
    readonly url: string;
    readonly title: string;
    readonly branchName: string;
    readonly teamKey: string;
  };
  /** The first message, with every piece of Linear text already framed as untrusted. */
  readonly prompt: string;
  /** The route's or the default setting's mode; policy and the server default apply after. */
  readonly runtimeMode: RuntimeMode | null;
}

export interface HostProject {
  readonly id: string;
  readonly name: string;
  /** The workspace root, which tells apart projects of the same name. */
  readonly folder: string;
  readonly repository: string | null;
  readonly hostname: string | null;
}

export interface HostThreadSnapshot {
  readonly projectId: string;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  /** Ordered by ordinal. */
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly requests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly pullRequestUrls: ReadonlyArray<string>;
  /** Whether the thread still links the Linear issue the snapshot was asked about. */
  readonly issueLinked: boolean;
}

/** An issue linked to a thread, as far as the Linear agent cares. */
export interface HostIssueLink {
  readonly tracker: string;
  /** The tracker's own key, such as `ENG-12`. */
  readonly key: string;
  readonly url: string;
  readonly title: string;
  readonly source: "manual" | "agent" | "linear-agent";
  readonly linkedAt: string;
}

export type HostEvent =
  | { readonly kind: "thread"; readonly threadId: string }
  /** The thread's issue links changed: an idle session whose issue was unlinked ends. */
  | { readonly kind: "issue-synced"; readonly threadId: string }
  /** A new run: a session whose thread was idle (done, failed, stopped) is active again. */
  | {
      readonly kind: "run-created";
      readonly threadId: string;
      readonly runId: string;
      readonly ordinal: number;
    }
  | { readonly kind: "pull-request"; readonly threadId: string; readonly url: string };

export class LinearAgentHost extends Context.Service<
  LinearAgentHost,
  {
    /** The organization whose managed policy switches the agent off, if any. */
    readonly policyDenied: Effect.Effect<string | undefined>;
    readonly listPipelines: Effect.Effect<
      ReadonlyArray<{ readonly id: string; readonly name: string }>,
      LinearAgentHostError
    >;
    readonly listProjects: Effect.Effect<ReadonlyArray<HostProject>, LinearAgentHostError>;
    /** The project an issue tracker binding already maps the team to. */
    readonly boundProject: (teamKey: string) => Effect.Effect<string | null, LinearAgentHostError>;
    readonly launchChat: (
      request: HostLaunchRequest,
    ) => Effect.Effect<{ readonly threadId: string }, LinearAgentHostError>;
    readonly startPipeline: (
      request: HostLaunchRequest & { readonly pipelineId: string },
    ) => Effect.Effect<
      { readonly runId: string; readonly parentThreadId: string },
      LinearAgentHostError
    >;
    /** Linking a linked thread is a no-op. */
    readonly linkThread: (input: {
      readonly threadId: string;
      readonly issue: {
        readonly identifier: string;
        readonly url: string;
        readonly title: string;
        readonly teamKey: string;
      };
    }) => Effect.Effect<void, LinearAgentHostError>;
    readonly sendMessage: (input: {
      readonly threadId: string;
      readonly text: string;
    }) => Effect.Effect<void, LinearAgentHostError>;
    /** The run that was asked to stop, or null when the thread had no active work. */
    readonly interrupt: (
      threadId: string,
    ) => Effect.Effect<{ readonly runId: string | null }, LinearAgentHostError>;
    readonly cancelPipeline: (runId: string) => Effect.Effect<void, LinearAgentHostError>;
    readonly pipelineAction: (input: {
      readonly runId: string;
      readonly stepIndex: number;
      readonly action: "continue" | "skip" | "retry";
    }) => Effect.Effect<void, LinearAgentHostError>;
    readonly respondApproval: (input: {
      readonly threadId: string;
      readonly requestId: string;
      readonly decision: string;
    }) => Effect.Effect<void, LinearAgentHostError>;
    readonly respondInput: (input: {
      readonly threadId: string;
      readonly requestId: string;
      readonly questionId: string | undefined;
      readonly answer: string;
    }) => Effect.Effect<void, LinearAgentHostError>;
    /** Where a person opens the thread from outside; null without a public URL. */
    readonly openUrl: (threadId: string) => Effect.Effect<string | null>;
    /** Loads the mirrored items of the runs `itemsFor` picks; all runs when it is omitted. */
    readonly readThread: (
      threadId: string,
      issueIdentifier: string,
      itemsFor?: (run: OrchestrationV2Run) => boolean,
    ) => Effect.Effect<HostThreadSnapshot | null, LinearAgentHostError>;
    readonly readRun: (runId: string) => Effect.Effect<PipelineRun, LinearAgentHostError>;
    /** The issues linked to a thread; null when the thread does not exist. */
    readonly threadLinks: (
      threadId: string,
    ) => Effect.Effect<ReadonlyArray<HostIssueLink> | null, LinearAgentHostError>;
    /** Every link or unlink, with the thread's links as they are after it. */
    readonly linkEvents: Stream.Stream<{
      readonly threadId: string;
      readonly links: ReadonlyArray<HostIssueLink>;
    }>;
    readonly events: Stream.Stream<HostEvent>;
    /** Emits once at subscription and after every change to this one pipeline run. */
    readonly runChanges: (runId: string) => Stream.Stream<void>;
  }
>()("t3/linearAgent/LinearAgentHost") {}

const LINEAR = IssueTrackerKind.make("linear");

const hostError = (message: string) => new LinearAgentHostError({ message });

const failed =
  (what: string) =>
  <E extends { readonly message: string }>(error: E) =>
    hostError(`${what}: ${error.message}`);

const emptyCapabilities = {
  create: false,
  edit: false,
  comment: false,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: false,
} as const;

const make = Effect.gen(function* () {
  const issueLaunch = yield* IssueLaunchService.IssueLaunchService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const pipelines = yield* PipelineService.PipelineService;
  const projects = yield* ProjectService.ProjectService;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const resolveBase = (yield* PublicAccess.PublicAccess).resolveUrl;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const policyDenied = Effect.sync(() => policyBlock(policy)?.organization);

  const listPipelines = pipelines.list().pipe(
    Effect.map(({ pipelines: found }) => found.map(({ id, name }) => ({ id, name }))),
    Effect.mapError(failed("Could not list pipelines")),
  );

  const listProjects = projects.listShells().pipe(
    Effect.map((shells) =>
      shells.map((shell): HostProject => {
        const identity = shell.repositoryIdentity;
        const web = identity?.webUrl;
        return {
          id: shell.id,
          name: shell.title,
          folder: shell.workspaceRoot,
          repository:
            identity?.owner !== undefined && identity.name !== undefined
              ? `${identity.owner}/${identity.name}`
              : null,
          hostname: web === undefined ? null : URL.canParse(web) ? new URL(web).hostname : null,
        };
      }),
    ),
    Effect.mapError(failed("Could not list projects")),
  );

  const boundProject: LinearAgentHost["Service"]["boundProject"] = Effect.fn(
    "LinearAgentHost.boundProject",
  )(function* (teamKey) {
    const shells = yield* projects
      .listShells()
      .pipe(Effect.mapError(failed("Could not list projects")));
    const bound = yield* bindings.list().pipe(Effect.mapError(failed("Could not read bindings")));
    const wanted = teamKey.toLowerCase();
    for (const [projectId, binding] of bound) {
      if (binding.tracker !== "linear") continue;
      if (!shells.some((shell) => shell.id === projectId)) continue;
      if (issueTrackerBindingScopes(binding).some((scope) => scope.toLowerCase() === wanted)) {
        return projectId;
      }
    }
    return null;
  });

  const issueDetail = (request: HostLaunchRequest, now: string): IssueDetail => ({
    tracker: LINEAR,
    host: "linear.app",
    scope: request.issue.teamKey,
    key: request.issue.identifier,
    displayKey: request.issue.identifier,
    title: request.issue.title,
    url: request.issue.url,
    author: null,
    state: { category: "open", name: "Todo" },
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...(request.issue.branchName === "" ? {} : { branchName: request.issue.branchName }),
    projectId: ProjectId.make(request.projectId),
    projectTitle: "Linear",
    writable: false,
    capabilities: emptyCapabilities,
    viewerPermissions: {
      setState: false,
      comment: false,
      edit: false,
      labels: false,
      assignees: false,
    },
    states: [],
    viewer: null,
    // The text reaches the agent through the framed prompt, never through the issue record.
    body: "",
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  });

  const prepare = Effect.fn("LinearAgentHost.prepare")(function* (request: HostLaunchRequest) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const projectId = ProjectId.make(request.projectId);
    const plan = yield* issueLaunch
      .prepare({
        ref: {
          projectId,
          tracker: LINEAR,
          host: "linear.app",
          scope: request.issue.teamKey,
          key: request.issue.identifier,
        },
        projectId,
        detail: issueDetail(request, now),
      })
      .pipe(Effect.mapError(failed("Could not prepare the launch")));
    return { plan, projectId };
  });

  const launchSettings = Effect.fn("LinearAgentHost.launchSettings")(function* (
    request: HostLaunchRequest,
  ) {
    const projectId = ProjectId.make(request.projectId);
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(failed("Could not read the server settings")),
    );
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project))
      return yield* hostError(`Project ${request.projectId} was not found.`);
    const projectSettings = resolveProjectSettings(settings, projectId, project.value).settings;
    const available = yield* providers.getProviders;
    const modelSelection = resolveNewThreadModelSelection({
      defaultSelection: projectSettings.defaultModelSelection,
      fallbackSelection: projectSettings.fallbackModelSelection,
      providers: available,
      settings: projectSettings,
      projectId,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    }).selection;
    if (modelSelection === null || modelSelection === undefined) {
      return yield* hostError(
        `Project ${project.value.title} has no default model. Pick one in J4 Code settings.`,
      );
    }
    const wanted = request.runtimeMode ?? projectSettings.defaultRuntimeMode;
    const runtimeMode = clampManagedRuntimeMode(policy.summary, wanted);
    if (runtimeMode === undefined) {
      return yield* hostError("Managed policy allows no runtime mode for this work.");
    }
    return { modelSelection, runtimeMode };
  });

  const strategyFor = (branchName: string) =>
    ({
      type: "worktree",
      baseRef: "HEAD",
      ...(branchName === "" ? {} : { branch: branchName }),
      freeBranchName: true,
    }) as const;

  const launchChat: LinearAgentHost["Service"]["launchChat"] = Effect.fn(
    "LinearAgentHost.launchChat",
  )(function* (request) {
    const { plan, projectId } = yield* prepare(request);
    const { modelSelection, runtimeMode } = yield* launchSettings(request);
    const commandId = CommandId.make(`linear-agent:launch:${request.sessionId}`);
    const result = yield* launches
      .launch({
        commandId,
        threadId: ThreadId.make(commandId),
        projectId,
        title: `${request.issue.identifier}: ${request.issue.title}`,
        titleRenamed: true,
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        workspaceStrategy: strategyFor(plan.branchName),
        initialMessage: {
          messageId: MessageId.make(commandId),
          text: request.prompt,
          attachments: [],
        },
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("Could not start the chat")));
    return { threadId: result.threadId };
  });

  const startPipeline: LinearAgentHost["Service"]["startPipeline"] = Effect.fn(
    "LinearAgentHost.startPipeline",
  )(function* (request) {
    const { plan, projectId } = yield* prepare(request);
    const commandId = CommandId.make(`linear-agent:pipeline:${request.sessionId}`);
    const { run } = yield* pipelines
      .start(
        {
          commandId,
          pipelineId: PipelineId.make(request.pipelineId),
          projectId,
          input: request.prompt,
          workspaceStrategy: strategyFor(plan.branchName),
          creationSource: "server",
        },
        { createdBy: "system" },
      )
      .pipe(Effect.mapError(failed("Could not start the pipeline")));
    return { runId: run.id, parentThreadId: run.parentThreadId };
  });

  const linkThread: LinearAgentHost["Service"]["linkThread"] = Effect.fn(
    "LinearAgentHost.linkThread",
  )(function* (input) {
    const threadId = ThreadId.make(input.threadId);
    const shell = yield* orchestrator
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("Could not read the thread")));
    if (shell === null) return yield* hostError(`Thread ${input.threadId} was not found.`);
    yield* issueLaunch
      .linkThread({
        threadId,
        issue: {
          projectId: shell.projectId,
          tracker: LINEAR,
          host: "linear.app",
          scope: input.issue.teamKey,
          key: input.issue.identifier,
          url: input.issue.url,
          displayKey: input.issue.identifier,
          title: input.issue.title,
        },
        source: "linear-agent",
      })
      .pipe(Effect.mapError(failed("Could not link the thread")));
  });

  const projectOf = Effect.fn("LinearAgentHost.projectOf")(function* (threadId: ThreadId) {
    const shell = yield* orchestrator
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("Could not read the thread")));
    if (shell === null) return yield* hostError(`Thread ${threadId} was not found.`);
    return shell.projectId;
  });

  const freshCommandId = (tag: string) =>
    randomUuidV4.pipe(Effect.map((uuid) => CommandId.make(`linear-agent:${tag}:${uuid}`)));

  const sendMessage: LinearAgentHost["Service"]["sendMessage"] = Effect.fn(
    "LinearAgentHost.sendMessage",
  )(function* (input) {
    const threadId = ThreadId.make(input.threadId);
    const projectId = yield* projectOf(threadId);
    const commandId = yield* freshCommandId("message");
    yield* threads
      .sendToThread({
        projectId,
        commandId,
        threadId,
        messageId: MessageId.make(commandId),
        text: input.text,
        attachments: [],
        mode: "auto",
        createdBy: "system",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("Could not send the message")));
  });

  const interrupt: LinearAgentHost["Service"]["interrupt"] = Effect.fn("LinearAgentHost.interrupt")(
    function* (id) {
      const threadId = ThreadId.make(id);
      const projectId = yield* projectOf(threadId);
      const result = yield* threads
        .interruptThread({
          projectId,
          commandId: yield* freshCommandId("interrupt"),
          threadId,
          reason: "Stopped from Linear",
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      return { runId: result.type === "interrupt_requested" ? result.run.id : null };
    },
  );

  const cancelPipeline: LinearAgentHost["Service"]["cancelPipeline"] = (runId) =>
    pipelines
      .cancel({ runId: PipelineRunId.make(runId) })
      .pipe(Effect.asVoid, Effect.mapError(failed("Could not cancel the run")));

  const pipelineAction: LinearAgentHost["Service"]["pipelineAction"] = (input) => {
    const target = { runId: PipelineRunId.make(input.runId), stepIndex: input.stepIndex };
    const run =
      input.action === "continue"
        ? pipelines.continueRun(target)
        : input.action === "skip"
          ? pipelines.skipStep(target)
          : pipelines.retryStep(target);
    return run.pipe(Effect.asVoid, Effect.mapError(failed("Could not update the run")));
  };

  const respond = Effect.fn("LinearAgentHost.respond")(function* (
    threadId: string,
    body: {
      readonly requestId: string;
      readonly decision?: ProviderApprovalDecision;
      readonly answers?: Readonly<Record<string, unknown>>;
    },
  ) {
    yield* threads
      .dispatch({
        type: "runtime-request.respond",
        threadId: ThreadId.make(threadId),
        commandId: yield* freshCommandId("respond"),
        requestId: RuntimeRequestId.make(body.requestId),
        ...(body.decision === undefined ? {} : { decision: body.decision }),
        ...(body.answers === undefined ? {} : { answers: body.answers }),
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("Could not answer the request")));
  });

  const respondApproval: LinearAgentHost["Service"]["respondApproval"] = (input) =>
    respond(input.threadId, {
      requestId: input.requestId,
      decision: input.decision as ProviderApprovalDecision,
    });

  const respondInput: LinearAgentHost["Service"]["respondInput"] = (input) =>
    respond(input.threadId, {
      requestId: input.requestId,
      answers: { [input.questionId ?? "answer"]: input.answer },
    });

  const openUrl: LinearAgentHost["Service"]["openUrl"] = Effect.fn("LinearAgentHost.openUrl")(
    function* (threadId) {
      const base = yield* resolveBase;
      if (Option.isNone(base)) return null;
      return `${base.value}/${yield* environment.getEnvironmentId}/${threadId}`;
    },
  );

  const readThread: LinearAgentHost["Service"]["readThread"] = Effect.fn(
    "LinearAgentHost.readThread",
  )(
    function* (id, issueIdentifier, itemsFor) {
      const threadId = ThreadId.make(id);
      const records = yield* threads.getThreadRecords(threadId, ["runs", "runtimeRequests"]);
      const { thread } = records;
      // Runs mirrored to the end are skipped, so a long thread does not decode its whole history.
      const runIds = (itemsFor === undefined ? records.runs : records.runs.filter(itemsFor)).map(
        (run) => run.id,
      );
      const items =
        runIds.length === 0
          ? []
          : (yield* threads.getThreadRecords(threadId, ["turnItems"], {
              turnItemRunIds: runIds,
              turnItemTypes: MIRRORED_ITEM_TYPES,
            })).turnItems;
      return {
        projectId: thread.projectId,
        runs: records.runs,
        items: items.toSorted((a, b) => a.ordinal - b.ordinal),
        requests: records.runtimeRequests,
        pullRequestUrls: (thread.pullRequests ?? []).map((link) => link.url),
        issueLinked: (thread.issues ?? []).some(
          (link) => link.tracker === "linear" && link.key === issueIdentifier,
        ),
      };
    },
    Effect.mapError(failed("Could not read the thread")),
  );

  const toHostLinks = (
    issues: ReadonlyArray<{
      readonly tracker: string;
      readonly key: string;
      readonly url: string;
      readonly title: string;
      readonly source: HostIssueLink["source"];
      readonly linkedAt: string;
    }>,
  ): ReadonlyArray<HostIssueLink> =>
    issues.map(({ tracker, key, url, title, source, linkedAt }) => ({
      tracker,
      key,
      url,
      title,
      source,
      linkedAt,
    }));

  const threadLinks: LinearAgentHost["Service"]["threadLinks"] = Effect.fn(
    "LinearAgentHost.threadLinks",
  )(function* (id) {
    const shell = yield* orchestrator
      .getThreadShell(ThreadId.make(id))
      .pipe(Effect.mapError(failed("Could not read the thread")));
    return shell === null ? null : toHostLinks(shell.issues ?? []);
  });

  const linkEvents: LinearAgentHost["Service"]["linkEvents"] = orchestrator.streamDomainEvents.pipe(
    Stream.flatMap((event) =>
      event.type === "thread.issue-synced"
        ? Stream.make({ threadId: event.threadId, links: toHostLinks(event.payload.issues ?? []) })
        : Stream.empty,
    ),
    Stream.catchCause(() => Stream.empty),
  );

  const readRun: LinearAgentHost["Service"]["readRun"] = (runId) =>
    pipelines
      .getRun(PipelineRunId.make(runId))
      .pipe(Effect.mapError(failed("Could not read the run")));

  const events: LinearAgentHost["Service"]["events"] = orchestrator.streamDomainEvents.pipe(
    Stream.map((event): HostEvent | null => {
      switch (event.type) {
        case "thread.pull-request-link-updated":
          return { kind: "pull-request", threadId: event.threadId, url: event.payload.url };
        case "run.created":
          return {
            kind: "run-created",
            threadId: event.threadId,
            runId: event.payload.id,
            ordinal: event.payload.ordinal,
          };
        case "thread.issue-synced":
          return { kind: "issue-synced", threadId: event.threadId };
        case "run.updated":
        case "turn-item.updated":
        case "runtime-request.updated":
          return { kind: "thread", threadId: event.threadId };
        default:
          return null;
      }
    }),
    Stream.filter((event): event is HostEvent => event !== null),
    Stream.catchCause(() => Stream.empty),
  );

  // One run's changes only: the live-runs feed re-reads every running run on any change.
  const runChanges: LinearAgentHost["Service"]["runChanges"] = (runId) =>
    pipelines.subscribeRun({ runId: PipelineRunId.make(runId) }).pipe(
      Stream.as(undefined),
      Stream.catchCause(() => Stream.empty),
    );

  return LinearAgentHost.of({
    policyDenied,
    listPipelines,
    listProjects,
    boundProject,
    launchChat,
    startPipeline,
    linkThread,
    sendMessage,
    interrupt,
    cancelPipeline,
    pipelineAction,
    respondApproval,
    respondInput,
    openUrl,
    readThread,
    readRun,
    threadLinks,
    linkEvents,
    events,
    runChanges,
  });
});

/**
 * Needs IssueLaunchService, ThreadLaunchService, ThreadManagementService, OrchestratorV2,
 * PipelineService, ProjectService, IssueTrackerBindingsRepository, ManagedPolicy,
 * ServerSettingsService, ProviderRegistry and ServerEnvironmentIdentity.
 */
export const layer = Layer.effect(LinearAgentHost, make);
