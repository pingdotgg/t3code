/**
 * Home: agent threads that act across every connected project and environment, the default Home
 * and the groups the user creates. The hub's server owns their state; calls to another environment
 * go through the desktop renderer's live connection to it and land on its `fleet.invoke`.
 * See docs/internals/home.md.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  RunId,
  IsoDateTime,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpProviderCapability,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadListInput,
  OrchestratorMcpThreadListResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadSendInput,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadStatus,
} from "./orchestratorMcp.ts";
import {
  OrchestrationV2DispatchCommandResult,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { Project } from "./project.ts";
import { ThreadMetadataMcpUpdateResult } from "./threadMetadataMcp.ts";
import {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderInteractionMode,
  ProviderRequestKind,
  ProviderUserInputAnswers,
  RuntimeMode,
} from "./providerPolicy.ts";

/** Why Home watches a thread. Threads Home launched also stop notifying the user. */
export const HomeWatchReason = Schema.Literals(["launched", "requested"]);
export type HomeWatchReason = typeof HomeWatchReason.Type;

export const HomeWatch = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  reason: HomeWatchReason,
});
export type HomeWatch = typeof HomeWatch.Type;

/** "home" is the default Home; any other id is a group the user created, named by its slug. */
export const HomeId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,39}$/)).pipe(
  Schema.brand("HomeId"),
);
export type HomeId = typeof HomeId.Type;

export const DEFAULT_HOME_ID = HomeId.make("home");

/**
 * One Home on the hub: the default Home or a group the user created for one
 * area of work. Homes live in server settings so every client sees them with
 * the settings it already streams, but clients cannot patch them: only the
 * Home RPCs and Home's own tools change them.
 */
export const Home = Schema.Struct({
  id: HomeId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  /** The current thread of this Home. Null while it is off. */
  threadId: Schema.NullOr(ThreadId).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Wake this Home for every thread in the fleet, not only watched ones. */
  watchAll: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  watches: Schema.Array(HomeWatch).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type Home = typeof Home.Type;

/** What a watch evaluation reads: one Home, or every Home's watches together. */
export type HomeWatchSet = Pick<Home, "threadId" | "watchAll" | "watches">;

export const defaultHome = (homes: ReadonlyArray<Home>): Home =>
  homes.find((home) => home.id === DEFAULT_HOME_ID) ?? {
    id: DEFAULT_HOME_ID,
    name: "Home",
    threadId: null,
    watchAll: false,
    watches: [],
  };

/** The Homes that are on, the default Home first, then groups by name. */
export const homesOn = (homes: ReadonlyArray<Home>): ReadonlyArray<Home & { threadId: ThreadId }> =>
  homes
    .filter((home): home is Home & { threadId: ThreadId } => home.threadId !== null)
    .slice()
    .sort((left, right) =>
      left.id === DEFAULT_HOME_ID
        ? -1
        : right.id === DEFAULT_HOME_ID
          ? 1
          : left.name.localeCompare(right.name),
    );

/**
 * Every Home that is on, watched together, so a watch evaluation diffs each
 * thread once. A thread two Homes watch keeps the stronger "launched" reason.
 * `threadId` is the first Home on, null when none is.
 */
export function watchedByAnyHome(homes: ReadonlyArray<Home>): HomeWatchSet {
  const on = homesOn(homes);
  const watches = new Map<string, HomeWatch>();
  for (const home of on) {
    for (const watch of home.watches) {
      const key = `${watch.environmentId}\u0000${watch.threadId}`;
      if (watches.get(key)?.reason !== "launched") watches.set(key, watch);
    }
  }
  return {
    threadId: on[0]?.threadId ?? null,
    watchAll: on.some((home) => home.watchAll),
    watches: [...watches.values()],
  };
}

/**
 * Settings files from before groups hold one Home under `home`. Reads it as
 * the default Home so a Home that is on stays on; the next save writes `homes`.
 */
export function migrateLegacyHomeSettings(file: unknown): unknown {
  if (typeof file !== "object" || file === null || !("home" in file)) return file;
  const { home, ...rest } = file as { readonly home: unknown } & Record<string, unknown>;
  if ("homes" in rest || typeof home !== "object" || home === null) return rest;
  return { ...rest, homes: [{ ...home, id: DEFAULT_HOME_ID, name: "Home" }] };
}

/**
 * Every Home thread's id starts with this, the current one and any a fresh
 * start left behind, so any client can label a message Home sent without
 * knowing which environment it came from.
 */
export const HOME_THREAD_ID_PREFIX = "home:";

export const isHomeThreadId = (threadId: string): boolean =>
  threadId.startsWith(HOME_THREAD_ID_PREFIX);

/**
 * Every thread Home launches has an id that starts with this, chosen before the
 * thread exists. Clients use it to leave those threads to Home instead of
 * notifying the user, with no race against Home's watch settings.
 */
export const HOME_LAUNCHED_THREAD_ID_PREFIX = "home-launched:";

export const isHomeLaunchedThreadId = (threadId: string): boolean =>
  threadId.startsWith(HOME_LAUNCHED_THREAD_ID_PREFIX);

/** Watch reports T3 Code sends into Home's thread have message ids that start with this. */
export const HOME_REPORT_MESSAGE_ID_PREFIX = "home-report:";

export const isHomeReportMessageId = (messageId: string): boolean =>
  messageId.startsWith(HOME_REPORT_MESSAGE_ID_PREFIX);

/** Clients from before groups send no `homeId`; they mean the default Home. */
const homeIdOrDefault = HomeId.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_HOME_ID)));

export const HomeEnableInput = Schema.Struct({
  homeId: homeIdOrDefault,
  modelSelection: ModelSelection,
});
export type HomeEnableInput = typeof HomeEnableInput.Type;

export const HomeTarget = Schema.Struct({ homeId: homeIdOrDefault });
export type HomeTarget = typeof HomeTarget.Type;

export const HomeCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(60)),
  /** What this group owns, written below T3 Code's section of its AGENTS.md. */
  instructions: Schema.String.check(Schema.isMaxLength(4000)),
  modelSelection: ModelSelection,
});
export type HomeCreateInput = typeof HomeCreateInput.Type;

export const HomeCreateResult = Schema.Struct({ homeId: HomeId, threadId: ThreadId });
export type HomeCreateResult = typeof HomeCreateResult.Type;

/** The user adds a chat to a Home, or takes it out. */
export const HomeWatchInput = Schema.Struct({
  homeId: HomeId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type HomeWatchInput = typeof HomeWatchInput.Type;

export const HomeThreadResult = Schema.Struct({ threadId: ThreadId });
export type HomeThreadResult = typeof HomeThreadResult.Type;

export class HomeUnavailableError extends Schema.TaggedError<HomeUnavailableError>()(
  "HomeUnavailableError",
  { message: Schema.String },
) {}

/** The Home thread that asked, recorded as the sender of messages it causes. */
export const FleetActor = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type FleetActor = typeof FleetActor.Type;

const environmentIdField = OrchestratorMcpEnvironmentTarget;

export const FleetProjectListInput = Schema.Struct({
  environmentId: environmentIdField,
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
export type FleetProjectListInput = typeof FleetProjectListInput.Type;

export const FleetProjectListResult = Schema.Struct({
  projects: Schema.Array(Project),
  nextCursor: Schema.NullOr(NonNegativeInt),
});
export type FleetProjectListResult = typeof FleetProjectListResult.Type;

export const FleetThreadLaunchInput = Schema.Struct({
  environmentId: environmentIdField,
  /** Chosen by the hub, so Home's watch on the thread exists before the thread does. */
  threadId: Schema.optional(ThreadId),
  projectId: Schema.optional(ProjectId),
  scratch: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Launch without a project, in its own folder under the environment's Scratch project. Not with projectId or workspaceStrategy.",
    }),
  ),
  title: TrimmedNonEmptyString,
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  workspaceStrategy: Schema.optional(
    OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
      description:
        "Choose where this thread runs before starting its agent: worktree creates and binds a new checkout from baseRef; existing_worktree binds worktreePath; root uses the project checkout. Omitted means root, not the caller's worktree. For a PR stack use the parent branch as baseRef and startFromOrigin:false. Uncommitted changes are not copied.",
    }),
  ),
  message: Schema.optional(
    Schema.String.check(Schema.isMaxLength(120000)).annotate({
      description:
        "First task prompt, delivered after workspace preparation. Omit message and attachments to create an idle thread.",
    }),
  ),
});
export type FleetThreadLaunchInput = typeof FleetThreadLaunchInput.Type;

export const FleetThreadLaunchResult = Schema.Struct({
  threadId: ThreadId,
  link: Schema.optional(Schema.String),
  projectId: ProjectId,
  modelSelection: ModelSelection,
  runId: Schema.NullOr(RunId),
  status: Schema.NullOr(OrchestrationV2RunStatus),
});
export type FleetThreadLaunchResult = typeof FleetThreadLaunchResult.Type;

export const FleetThreadOrganizeAction = Schema.Literals([
  "pin",
  "unpin",
  "snooze",
  "unsnooze",
  "settle",
  "unsettle",
  "archive",
  "unarchive",
  "mark_unread",
]);
export type FleetThreadOrganizeAction = typeof FleetThreadOrganizeAction.Type;

export const FleetThreadOrganizeInput = Schema.Struct({
  environmentId: environmentIdField,
  threadId: Schema.optional(ThreadId),
  action: FleetThreadOrganizeAction,
  snoozedUntil: Schema.optional(IsoDateTime),
});
export type FleetThreadOrganizeInput = typeof FleetThreadOrganizeInput.Type;

export const FleetThreadRenameInput = Schema.Struct({
  environmentId: environmentIdField,
  threadId: ThreadId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type FleetThreadRenameInput = typeof FleetThreadRenameInput.Type;

export const FleetRequestsListInput = Schema.Struct({
  environmentId: environmentIdField,
  threadId: Schema.optional(ThreadId),
});
export type FleetRequestsListInput = typeof FleetRequestsListInput.Type;

export const FleetPendingRequestKind = Schema.Literals(["question", "approval"]);
export type FleetPendingRequestKind = typeof FleetPendingRequestKind.Type;

export const FleetRequestsListResult = Schema.Struct({
  /** Pending user questions. */
  requestIds: Schema.Array(RuntimeRequestId),
  /** Pending approvals. Only Home sees these. */
  approvalRequestIds: Schema.optional(Schema.Array(RuntimeRequestId)),
});
export type FleetRequestsListResult = typeof FleetRequestsListResult.Type;

export const FleetRequestTarget = Schema.Struct({
  environmentId: environmentIdField,
  threadId: Schema.optional(ThreadId),
  requestId: RuntimeRequestId,
});
export type FleetRequestTarget = typeof FleetRequestTarget.Type;

const FleetQuestion = Schema.Struct({
  id: Schema.String,
  header: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.String,
      value: Schema.optional(Schema.String),
      preview: Schema.optional(Schema.String),
    }),
  ),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean),
  initialAnswer: Schema.optional(Schema.String),
  required: Schema.optional(Schema.Boolean),
});

export const FleetRequestReadResult = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: Schema.optional(FleetPendingRequestKind),
  /** The questions of a user-input request; empty for an approval. */
  questions: Schema.Array(FleetQuestion),
  /** What an approval asks to do. */
  approval: Schema.optional(
    Schema.Struct({
      requestKind: ProviderRequestKind,
      prompt: Schema.NullOr(Schema.String),
      appName: Schema.NullOr(Schema.String),
      options: Schema.Array(ProviderApprovalOption),
    }),
  ),
});
export type FleetRequestReadResult = typeof FleetRequestReadResult.Type;

export const FleetRequestRespondInput = Schema.Struct({
  ...FleetRequestTarget.fields,
  answers: Schema.optional(ProviderUserInputAnswers),
  decision: Schema.optional(
    ProviderApprovalDecision.annotate({
      description: "Home only: the decision for a pending approval.",
    }),
  ),
});
export type FleetRequestRespondInput = typeof FleetRequestRespondInput.Type;

/** The providers another environment offers, for picking a model there. */
export const FleetCapabilitiesResult = Schema.Struct({
  providers: Schema.Array(OrchestratorMcpProviderCapability),
});
export type FleetCapabilitiesResult = typeof FleetCapabilitiesResult.Type;

/**
 * The environment a cloud chat's host offers for running jobs in throwaway copies of the chat's
 * machine. Only `forks.run`, `forks.status` and `forks.cancel` work there.
 */
export const CLOUD_FORKS_ENVIRONMENT_ID = EnvironmentId.make("cloud:forks");

export const FleetForkJob = Schema.Struct({
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(20000)).annotate({
    description: "Shell command, run with bash -lc.",
  }),
  cwd: Schema.optional(
    TrimmedNonEmptyString.annotate({
      description: "Absolute directory to run in. Defaults to the chat's checkout.",
    }),
  ),
  outputs: Schema.optional(
    Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(32)).annotate({
      description: "Files or directories to keep, relative to cwd or absolute.",
    }),
  ),
  timeoutSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })).annotate({
      description: "Stop the job after this long. The host caps it.",
    }),
  ),
  size: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
      description:
        "A machine size the host names, such as large or xlarge. Only self-hosted servers have sizes; a copy of a cloud machine has the machine's own size.",
    }),
  ),
});
export type FleetForkJob = typeof FleetForkJob.Type;

export const FleetForkRunInput = Schema.Struct({
  jobs: Schema.Array(FleetForkJob).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  concurrency: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })).annotate({
      description: "Copies running at once. Defaults to the host's per-chat limit.",
    }),
  ),
  copyBack: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Also copy each job's outputs into this machine, under the folder the result names, when they fit the host's size cap.",
    }),
  ),
});
export type FleetForkRunInput = typeof FleetForkRunInput.Type;

export const FleetForkStatusInput = Schema.Struct({
  batchId: TrimmedNonEmptyString,
  waitSeconds: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 45 })).annotate({
      description: "Wait up to this long for the batch to finish before answering.",
    }),
  ),
});
export type FleetForkStatusInput = typeof FleetForkStatusInput.Type;

export const FleetForkCancelInput = Schema.Struct({
  batchId: TrimmedNonEmptyString,
  jobs: Schema.optional(
    Schema.Array(NonNegativeInt).check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
      description: "Indexes of the jobs to cancel. Defaults to every unfinished job.",
    }),
  ),
});
export type FleetForkCancelInput = typeof FleetForkCancelInput.Type;

export const FleetForkJobState = Schema.Union([
  Schema.Struct({
    index: NonNegativeInt,
    state: Schema.Literals(["queued", "running", "cancelled"]),
  }),
  Schema.Struct({
    index: NonNegativeInt,
    state: Schema.Literal("exited"),
    exitCode: Schema.Int,
    timedOut: Schema.Boolean,
    durationMs: NonNegativeInt,
    stdoutTail: Schema.String,
    stderrTail: Schema.String,
    /** Holds the job's stdout.log and stderr.log. */
    logsUri: Schema.optional(Schema.String),
    /** Holds each listed output at its path as given, absolute ones without the leading slash. */
    outputsUri: Schema.optional(Schema.String),
    /** Where its outputs were copied on the chat's machine, with copyBack. */
    copiedTo: Schema.optional(Schema.String),
    /** Why some outputs were not kept. */
    outputsProblem: Schema.optional(Schema.String),
  }),
  Schema.Struct({ index: NonNegativeInt, state: Schema.Literal("failed"), message: Schema.String }),
]);
export type FleetForkJobState = typeof FleetForkJobState.Type;

export const FleetForkBatch = Schema.Struct({
  batchId: TrimmedNonEmptyString,
  state: Schema.Literals(["running", "finished"]),
  jobs: Schema.Array(FleetForkJobState),
});
export type FleetForkBatch = typeof FleetForkBatch.Type;

const operation = <const Op extends string, S extends Schema.Top>(op: Op, input: S) =>
  Schema.Struct({ op: Schema.Literal(op), input });

/** One operation Home asks an environment to run, with the user's reach. */
export const FleetRequest = Schema.Union([
  operation("capabilities", OrchestratorMcpCapabilitiesInput),
  operation("projects.list", FleetProjectListInput),
  operation("threads.list", OrchestratorMcpThreadListInput),
  operation("threads.read", OrchestratorMcpThreadReadInput),
  operation("threads.launch", FleetThreadLaunchInput),
  operation("threads.send", OrchestratorMcpThreadSendInput),
  operation("threads.interrupt", OrchestratorMcpThreadInterruptInput),
  operation("threads.organize", FleetThreadOrganizeInput),
  operation("threads.rename", FleetThreadRenameInput),
  operation("requests.list", FleetRequestsListInput),
  operation("requests.read", FleetRequestTarget),
  operation("requests.respond", FleetRequestRespondInput),
  operation("forks.run", FleetForkRunInput),
  operation("forks.status", FleetForkStatusInput),
  operation("forks.cancel", FleetForkCancelInput),
]);
export type FleetRequest = typeof FleetRequest.Type;
export type FleetOperation = FleetRequest["op"];

/** The result schema of each operation. Results cross the wire untyped and are decoded with these. */
export const FleetResults = {
  capabilities: FleetCapabilitiesResult,
  "projects.list": FleetProjectListResult,
  "threads.list": OrchestratorMcpThreadListResult,
  "threads.read": OrchestratorMcpThreadReadResult,
  "threads.launch": FleetThreadLaunchResult,
  "threads.send": OrchestratorMcpThreadSendResult,
  "threads.interrupt": OrchestratorMcpThreadInterruptResult,
  "threads.organize": OrchestrationV2DispatchCommandResult,
  "threads.rename": ThreadMetadataMcpUpdateResult,
  "requests.list": FleetRequestsListResult,
  "requests.read": FleetRequestReadResult,
  "requests.respond": OrchestrationV2DispatchCommandResult,
  "forks.run": FleetForkBatch,
  "forks.status": FleetForkBatch,
  "forks.cancel": FleetForkBatch,
} satisfies Record<FleetOperation, Schema.Top>;
export type FleetResult<Op extends FleetOperation> = (typeof FleetResults)[Op]["Type"];
export type FleetInput<Op extends FleetOperation> = Extract<FleetRequest, { op: Op }>["input"];

/** Runs one fleet operation on the environment that receives it. */
export const FleetInvokeInput = Schema.Struct({ actor: FleetActor, request: FleetRequest });
export type FleetInvokeInput = typeof FleetInvokeInput.Type;

/**
 * The chat an environment holds when it is one chat's own machine, as its
 * relay last read it, so listing and filtering never wake that machine.
 */
export const FleetEnvironmentChat = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  status: OrchestratorMcpThreadStatus,
  updatedAt: IsoDateTime,
});
export type FleetEnvironmentChat = typeof FleetEnvironmentChat.Type;

export const FleetEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  connected: Schema.Boolean,
  chat: Schema.optional(FleetEnvironmentChat),
});
export type FleetEnvironment = typeof FleetEnvironment.Type;

/** A desktop renderer offering to relay Home's calls to its connections. */
export const FleetHostRegistration = Schema.Struct({
  clientId: TrimmedNonEmptyString,
  environments: Schema.Array(FleetEnvironment),
});
export type FleetHostRegistration = typeof FleetHostRegistration.Type;

export const FleetHostRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  invoke: FleetInvokeInput,
});
export type FleetHostRequest = typeof FleetHostRequest.Type;

export const FleetHostResponse = Schema.Union([
  Schema.Struct({ requestId: TrimmedNonEmptyString, result: Schema.Unknown }),
  Schema.Struct({ requestId: TrimmedNonEmptyString, failure: OrchestratorMcpFailure }),
]);
export type FleetHostResponse = typeof FleetHostResponse.Type;

export const HomeWatchEventKind = Schema.Literals([
  "completed",
  "failed",
  "question",
  "approval",
  // The thread was settled or archived; its watch ends without waking Home.
  "ended",
]);
export type HomeWatchEventKind = typeof HomeWatchEventKind.Type;

export const HomeWatchEvent = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  threadId: ThreadId,
  title: Schema.String.check(Schema.isMaxLength(300)),
  kind: HomeWatchEventKind,
  detail: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
});
export type HomeWatchEvent = typeof HomeWatchEvent.Type;

export const HomeWatchReport = Schema.Struct({ events: Schema.Array(HomeWatchEvent) });
export type HomeWatchReport = typeof HomeWatchReport.Type;
