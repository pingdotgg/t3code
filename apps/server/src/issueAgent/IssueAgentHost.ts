/**
 * The seam between an issue-tracker agent (Linear, Jira) and the rest of the server. The session
 * handler and the mirror talk to this interface only, so tests replace it with a fake; the live
 * implementation is built by `makeIssueAgentHost` from the real launch, pipeline, thread and
 * policy services. Each agent supplies its tracker name, default host and message strings.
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
  type ThreadIssueLinkSource,
  type OrchestrationV2DomainEvent,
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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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

export class IssueAgentHostError extends Schema.TaggedError<IssueAgentHostError>()(
  "IssueAgentHostError",
  { message: Schema.String },
) {}

export interface IssueAgentHostConfig {
  /** The issue tracker kind, e.g. "linear". */
  readonly tracker: string;
  /** The host of an issue unless a request names its own (Jira hosts are per site). */
  readonly host: string;
  /** Prefix of every command id this agent issues, e.g. "linear-agent". */
  readonly commandPrefix: string;
  /** The interrupt reason shown on a stopped thread, e.g. "Stopped from Linear". */
  readonly stopReason: string;
  /** A stop also cancels the thread's queued runs, which would start once the active one ends. */
  readonly cancelQueuedOnStop: boolean;
  readonly linkSource: ThreadIssueLinkSource;
  /** The project title of the synthetic issue record handed to the launch service. */
  readonly displayTitle: string;
  /** The only turn item types the agent's mirror reads; `readThread` loads no others. */
  readonly mirroredItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  /** The organization whose managed policy switches this agent off, if any. */
  readonly policyDenied: (policy: ManagedPolicy.ManagedPolicy["Service"]) => string | undefined;
}

export interface HostLaunchRequest {
  /** Makes the launch idempotent: a redelivered webhook resumes the same thread or run. */
  readonly sessionId: string;
  readonly projectId: string;
  readonly issue: {
    readonly identifier: string;
    readonly url: string;
    readonly title: string;
    readonly branchName: string;
    /** The tracker's grouping: the team key for Linear, the project key for Jira. */
    readonly teamKey: string;
    /** The issue's host when it differs from the config's default. */
    readonly host?: string;
  };
  /** The first message, with every piece of tracker text already framed as untrusted. */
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
  /** The git remote's URL, which another machine clones from. */
  readonly remoteUrl?: string | null;
}

export interface HostThreadSnapshot {
  readonly projectId: string;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  /** Ordered by ordinal. */
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly requests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly pullRequestUrls: ReadonlyArray<string>;
  /** Whether the thread still links the tracker issue the snapshot was asked about. */
  readonly issueLinked: boolean;
}

/** An issue linked to a thread, as far as the agents care. */
export interface HostIssueLink {
  readonly tracker: string;
  /** The tracker's own key, such as `ENG-12`. */
  readonly key: string;
  readonly url: string;
  readonly title: string;
  readonly source: ThreadIssueLinkSource;
  readonly linkedAt: string;
}

export type HostEvent =
  | { readonly kind: "thread"; readonly threadId: string }
  /** The thread's issue links changed; `links` are all of them after the change. */
  | {
      readonly kind: "issue-synced";
      readonly threadId: string;
      readonly links: ReadonlyArray<HostIssueLink>;
    }
  /** A new run: a session whose thread was idle (done, failed, stopped) is active again. */
  | {
      readonly kind: "run-created";
      readonly threadId: string;
      readonly runId: string;
      readonly ordinal: number;
    }
  | { readonly kind: "pull-request"; readonly threadId: string; readonly url: string };

export interface IssueAgentHostApi {
  /** The organization whose managed policy switches the agent off, if any. */
  readonly policyDenied: Effect.Effect<string | undefined>;
  /** The mode a chat in `projectId` runs in: `requested` or the project's default, clamped by policy. */
  readonly resolveRuntimeMode: (input: {
    readonly projectId: string;
    readonly requested: RuntimeMode | null;
  }) => Effect.Effect<RuntimeMode, IssueAgentHostError>;
  readonly listPipelines: Effect.Effect<
    ReadonlyArray<{ readonly id: string; readonly name: string }>,
    IssueAgentHostError
  >;
  readonly listProjects: Effect.Effect<ReadonlyArray<HostProject>, IssueAgentHostError>;
  /** The project an issue tracker binding already maps the team to. */
  readonly boundProject: (teamKey: string) => Effect.Effect<string | null, IssueAgentHostError>;
  readonly launchChat: (
    request: HostLaunchRequest,
  ) => Effect.Effect<{ readonly threadId: string }, IssueAgentHostError>;
  readonly startPipeline: (
    request: HostLaunchRequest & { readonly pipelineId: string },
  ) => Effect.Effect<
    { readonly runId: string; readonly parentThreadId: string },
    IssueAgentHostError
  >;
  /** Linking a linked thread is a no-op. */
  readonly linkThread: (input: {
    readonly threadId: string;
    readonly issue: {
      readonly identifier: string;
      readonly url: string;
      readonly title: string;
      readonly teamKey: string;
      readonly host?: string;
    };
  }) => Effect.Effect<void, IssueAgentHostError>;
  readonly sendMessage: (input: {
    readonly threadId: string;
    readonly text: string;
  }) => Effect.Effect<void, IssueAgentHostError>;
  /** The run that was asked to stop, or null when the thread had no active work. */
  readonly interrupt: (
    threadId: string,
  ) => Effect.Effect<{ readonly runId: string | null }, IssueAgentHostError>;
  readonly cancelPipeline: (runId: string) => Effect.Effect<void, IssueAgentHostError>;
  readonly pipelineAction: (input: {
    readonly runId: string;
    readonly stepIndex: number;
    readonly action: "continue" | "skip" | "retry";
  }) => Effect.Effect<void, IssueAgentHostError>;
  readonly respondApproval: (input: {
    readonly threadId: string;
    readonly requestId: string;
    readonly decision: string;
  }) => Effect.Effect<void, IssueAgentHostError>;
  readonly respondInput: (input: {
    readonly threadId: string;
    readonly requestId: string;
    readonly questionId: string | undefined;
    readonly answer: string;
  }) => Effect.Effect<void, IssueAgentHostError>;
  /** Where a person opens the thread from outside; null without a public URL. */
  readonly openUrl: (threadId: string) => Effect.Effect<string | null>;
  /** Loads the mirrored items of the runs `itemsFor` picks; all runs when it is omitted. */
  readonly readThread: (
    threadId: string,
    issueIdentifier: string,
    itemsFor?: (run: OrchestrationV2Run) => boolean,
  ) => Effect.Effect<HostThreadSnapshot | null, IssueAgentHostError>;
  readonly readRun: (runId: string) => Effect.Effect<PipelineRun, IssueAgentHostError>;
  /** The issues linked to a thread; null when the thread does not exist. */
  readonly threadLinks: (
    threadId: string,
  ) => Effect.Effect<ReadonlyArray<HostIssueLink> | null, IssueAgentHostError>;
  readonly events: Stream.Stream<HostEvent>;
  /** Emits once at subscription and after every change to this one pipeline run. */
  readonly runChanges: (runId: string) => Stream.Stream<void>;
}

const hostError = (message: string) => new IssueAgentHostError({ message });

const toHostLinks = (issues: ReadonlyArray<HostIssueLink>): ReadonlyArray<HostIssueLink> =>
  issues.map(({ tracker, key, url, title, source, linkedAt }) => ({
    tracker,
    key,
    url,
    title,
    source,
    linkedAt,
  }));

/** What a thread's domain event means to an agent's mirror; null for the ones it ignores. */
export const hostEventFromDomainEvent = (event: OrchestrationV2DomainEvent): HostEvent | null => {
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
      return {
        kind: "issue-synced",
        threadId: event.threadId,
        links: toHostLinks(event.payload.issues ?? []),
      };
    case "run.updated":
    case "turn-item.updated":
    case "runtime-request.updated":
      return { kind: "thread", threadId: event.threadId };
    default:
      return null;
  }
};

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

/**
 * Needs IssueLaunchService, ThreadLaunchService, ThreadManagementService, OrchestratorV2,
 * PipelineService, ProjectService, IssueTrackerBindingsRepository, ManagedPolicy,
 * ServerSettingsService, ProviderRegistry and ServerEnvironmentIdentity.
 */
export const makeIssueAgentHost = Effect.fn("IssueAgentHost.make")(function* (
  config: IssueAgentHostConfig,
) {
  const tracker = IssueTrackerKind.make(config.tracker);
  const hostOf = (issue: { readonly host?: string }) => issue.host ?? config.host;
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

  const policyDenied = Effect.sync(() => config.policyDenied(policy));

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
          remoteUrl: identity?.locator.remoteUrl ?? null,
        };
      }),
    ),
    Effect.mapError(failed("Could not list projects")),
  );

  const boundProject: IssueAgentHostApi["boundProject"] = Effect.fn("IssueAgentHost.boundProject")(
    function* (teamKey) {
      const shells = yield* projects
        .listShells()
        .pipe(Effect.mapError(failed("Could not list projects")));
      const bound = yield* bindings.list().pipe(Effect.mapError(failed("Could not read bindings")));
      const wanted = teamKey.toLowerCase();
      for (const [projectId, binding] of bound) {
        if (binding.tracker !== config.tracker) continue;
        if (!shells.some((shell) => shell.id === projectId)) continue;
        if (issueTrackerBindingScopes(binding).some((scope) => scope.toLowerCase() === wanted)) {
          return projectId;
        }
      }
      return null;
    },
  );

  const issueDetail = (request: HostLaunchRequest, now: string): IssueDetail => ({
    tracker,
    host: hostOf(request.issue),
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
    projectTitle: config.displayTitle,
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

  const prepare = Effect.fn("IssueAgentHost.prepare")(function* (request: HostLaunchRequest) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const projectId = ProjectId.make(request.projectId);
    const plan = yield* issueLaunch
      .prepare({
        ref: {
          projectId,
          tracker,
          host: hostOf(request.issue),
          scope: request.issue.teamKey,
          key: request.issue.identifier,
        },
        projectId,
        detail: issueDetail(request, now),
      })
      .pipe(Effect.mapError(failed("Could not prepare the launch")));
    return { plan, projectId };
  });

  const clampRuntimeMode = (
    projectSettings: { readonly defaultRuntimeMode: RuntimeMode },
    requested: RuntimeMode | null,
  ) => {
    const mode = clampManagedRuntimeMode(
      policy.summary,
      requested ?? projectSettings.defaultRuntimeMode,
    );
    return mode === undefined
      ? hostError("Managed policy allows no runtime mode for this work.")
      : Effect.succeed(mode);
  };

  const resolveRuntimeMode: IssueAgentHostApi["resolveRuntimeMode"] = Effect.fn(
    "IssueAgentHost.resolveRuntimeMode",
  )(function* (input) {
    const projectId = ProjectId.make(input.projectId);
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(failed("Could not read the server settings")),
    );
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project))
      return yield* hostError(`Project ${input.projectId} was not found.`);
    const projectSettings = resolveProjectSettings(settings, projectId, project.value).settings;
    return yield* clampRuntimeMode(projectSettings, input.requested);
  });

  const launchSettings = Effect.fn("IssueAgentHost.launchSettings")(function* (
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
    const runtimeMode = yield* clampRuntimeMode(projectSettings, request.runtimeMode);
    return { modelSelection, runtimeMode };
  });

  const strategyFor = (branchName: string) =>
    ({
      type: "worktree",
      baseRef: "HEAD",
      ...(branchName === "" ? {} : { branch: branchName }),
      freeBranchName: true,
    }) as const;

  const launchChat: IssueAgentHostApi["launchChat"] = Effect.fn("IssueAgentHost.launchChat")(
    function* (request) {
      const { plan, projectId } = yield* prepare(request);
      const { modelSelection, runtimeMode } = yield* launchSettings(request);
      const commandId = CommandId.make(`${config.commandPrefix}:launch:${request.sessionId}`);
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
    },
  );

  const startPipeline: IssueAgentHostApi["startPipeline"] = Effect.fn(
    "IssueAgentHost.startPipeline",
  )(function* (request) {
    const { plan, projectId } = yield* prepare(request);
    const commandId = CommandId.make(`${config.commandPrefix}:pipeline:${request.sessionId}`);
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

  const linkThread: IssueAgentHostApi["linkThread"] = Effect.fn("IssueAgentHost.linkThread")(
    function* (input) {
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
            tracker,
            host: hostOf(input.issue),
            scope: input.issue.teamKey,
            key: input.issue.identifier,
            url: input.issue.url,
            displayKey: input.issue.identifier,
            title: input.issue.title,
          },
          source: config.linkSource,
        })
        .pipe(Effect.mapError(failed("Could not link the thread")));
    },
  );

  const projectOf = Effect.fn("IssueAgentHost.projectOf")(function* (threadId: ThreadId) {
    const shell = yield* orchestrator
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed("Could not read the thread")));
    if (shell === null) return yield* hostError(`Thread ${threadId} was not found.`);
    return shell.projectId;
  });

  const freshCommandId = (tag: string) =>
    randomUuidV4.pipe(
      Effect.map((uuid) => CommandId.make(`${config.commandPrefix}:${tag}:${uuid}`)),
    );

  const sendMessage: IssueAgentHostApi["sendMessage"] = Effect.fn("IssueAgentHost.sendMessage")(
    function* (input) {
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
    },
  );

  // A run that moved on in the meantime fails to cancel; the interrupt below still runs.
  const cancelQueued = Effect.fn("IssueAgentHost.cancelQueued")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    const records = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(Effect.option);
    if (records._tag === "None") return;
    for (const run of records.value.runs.filter((candidate) => candidate.status === "queued")) {
      yield* threads
        .interruptThread({
          projectId,
          commandId: yield* freshCommandId("cancel-queued"),
          threadId,
          runId: run.id,
          reason: config.stopReason,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logDebug("Could not cancel a queued run", { runId: run.id, error }),
          ),
        );
    }
  });

  const interrupt: IssueAgentHostApi["interrupt"] = Effect.fn("IssueAgentHost.interrupt")(
    function* (id) {
      const threadId = ThreadId.make(id);
      const projectId = yield* projectOf(threadId);
      if (config.cancelQueuedOnStop) yield* cancelQueued(projectId, threadId);
      const result = yield* threads
        .interruptThread({
          projectId,
          commandId: yield* freshCommandId("interrupt"),
          threadId,
          reason: config.stopReason,
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      return { runId: result.type === "interrupt_requested" ? result.run.id : null };
    },
  );

  const cancelPipeline: IssueAgentHostApi["cancelPipeline"] = (runId) =>
    pipelines
      .cancel({ runId: PipelineRunId.make(runId) })
      .pipe(Effect.asVoid, Effect.mapError(failed("Could not cancel the run")));

  const pipelineAction: IssueAgentHostApi["pipelineAction"] = (input) => {
    const target = { runId: PipelineRunId.make(input.runId), stepIndex: input.stepIndex };
    const run =
      input.action === "continue"
        ? pipelines.continueRun(target)
        : input.action === "skip"
          ? pipelines.skipStep(target)
          : pipelines.retryStep(target);
    return run.pipe(Effect.asVoid, Effect.mapError(failed("Could not update the run")));
  };

  const respond = Effect.fn("IssueAgentHost.respond")(function* (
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

  const respondApproval: IssueAgentHostApi["respondApproval"] = (input) =>
    respond(input.threadId, {
      requestId: input.requestId,
      decision: input.decision as ProviderApprovalDecision,
    });

  const respondInput: IssueAgentHostApi["respondInput"] = (input) =>
    respond(input.threadId, {
      requestId: input.requestId,
      answers: { [input.questionId ?? "answer"]: input.answer },
    });

  const openUrl: IssueAgentHostApi["openUrl"] = Effect.fn("IssueAgentHost.openUrl")(
    function* (threadId) {
      const base = yield* resolveBase;
      if (Option.isNone(base)) return null;
      return `${base.value}/${yield* environment.getEnvironmentId}/${threadId}`;
    },
  );

  const readThread: IssueAgentHostApi["readThread"] = Effect.fn("IssueAgentHost.readThread")(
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
              turnItemTypes: config.mirroredItemTypes,
            })).turnItems;
      return {
        projectId: thread.projectId,
        runs: records.runs,
        items: items.toSorted((a, b) => a.ordinal - b.ordinal),
        requests: records.runtimeRequests,
        pullRequestUrls: (thread.pullRequests ?? []).map((link) => link.url),
        issueLinked: (thread.issues ?? []).some(
          (link) => link.tracker === config.tracker && link.key === issueIdentifier,
        ),
      };
    },
    Effect.mapError(failed("Could not read the thread")),
  );

  const threadLinks: IssueAgentHostApi["threadLinks"] = Effect.fn("IssueAgentHost.threadLinks")(
    function* (id) {
      const shell = yield* orchestrator
        .getThreadShell(ThreadId.make(id))
        .pipe(Effect.mapError(failed("Could not read the thread")));
      return shell === null ? null : toHostLinks(shell.issues ?? []);
    },
  );

  const readRun: IssueAgentHostApi["readRun"] = (runId) =>
    pipelines
      .getRun(PipelineRunId.make(runId))
      .pipe(Effect.mapError(failed("Could not read the run")));

  const events: IssueAgentHostApi["events"] = orchestrator.streamDomainEvents.pipe(
    Stream.map(hostEventFromDomainEvent),
    Stream.filter((event): event is HostEvent => event !== null),
    Stream.catchCause(() => Stream.empty),
  );

  // One run's changes only: the live-runs feed re-reads every running run on any change.
  const runChanges: IssueAgentHostApi["runChanges"] = (runId) =>
    pipelines.subscribeRun({ runId: PipelineRunId.make(runId) }).pipe(
      Stream.as(undefined),
      Stream.catchCause(() => Stream.empty),
    );

  return {
    policyDenied,
    resolveRuntimeMode,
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
    events,
    runChanges,
  } satisfies IssueAgentHostApi;
});
