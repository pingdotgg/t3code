import { AttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import {
  CommandId,
  MessageId,
  TurnItemId,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import {
  isCompactionCommandMessage,
  isMovedThreadId,
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  RUN_STOPPED_TO_MOVE_REASON,
  type OrchestrationV2Run,
  type OrchestrationV2PendingThreadHandoff,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadHandoffScratchFolder,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_TITLE_MAX_LENGTH,
  isThreadMoveMessage,
  OrchestratorMcpFailure,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpImportedSender,
  type OrchestratorMcpThreadImportInput,
} from "@t3tools/contracts/orchestratorMcp";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ThreadHandoffOption, ThreadHandoffProjectChoice } from "@t3tools/contracts/rpc";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import { trimToCodeUnits } from "@t3tools/shared/String";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { type ProjectListRow, ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { importableContext } from "../../orchestration-v2/importedHistory.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { importedThreadId } from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { queuedRunsInDeliveryOrder } from "../../orchestration-v2/QueuedRunOrder.ts";
import { forkParked } from "../../serverActivation.ts";
import { ThreadWorktreeRestore } from "../../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { threadPullRequestsOf } from "../../sourceControl/threadPullRequests.ts";
import { isPeerTransportFailure } from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { UPLOAD_OWNER_REFUSAL } from "./HandoffImport.ts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { placementProfileOfTags } from "@t3tools/shared/placement";

const isToolCall = (type: string) =>
  Orchestrator.TOOL_CALL_ITEM_TYPES.some((tool) => tool === type);

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and files. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments that can accept the move. */
    readonly options: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly options: ReadonlyArray<ThreadHandoffOption>; readonly scratch: boolean },
      ThreadHandoffError
    >;
    /**
     * Shows a card in the calling agent's thread asking its user to move it. Nothing moves
     * until a client answers with `start`; `environmentId` is a suggestion the user may change.
     */
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly environmentId?: EnvironmentId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly continuationPrompt?: string | undefined;
      },
    ) => Effect.Effect<
      { readonly environmentId?: EnvironmentId; readonly label?: string },
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. With `turnItemId` it accepts that
     * request, and while the asking turn still runs the thread moves once it ends. Returns the
     * state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      /** Auto machine selection makes the move, so an Auto-placed thread stays Auto-placed. */
      readonly autoPlaced?: boolean | undefined;
      /**
       * With `autoPlaced`, does not wait for a running turn to end: stops it between tool calls
       * and goes on there. Refused as `busy`, with nothing changed, when that finds no moment.
       */
      readonly midTurn?: boolean | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end, or
     * clears a failed one, so its notice closes on every client.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      readonly handoffId?: string | undefined;
    }) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * Makes a thread that was moved here an ordinary thread of this environment, for a user
     * here: it arrived fenced when its link is below full access, since this environment
     * cannot tell that a person accepted the move there.
     */
    readonly adopt: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

const stillFenced = (threadId: ThreadId) =>
  isMovedThreadId(threadId)
    ? "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."
    : "This thread was started over a limited link, so it cannot move to another machine.";

type ImportedPullRequest = NonNullable<OrchestratorMcpThreadImportInput["pullRequests"]>[number];

const importedPullRequest = (link: ThreadPullRequestLink): ImportedPullRequest => ({
  host: link.host,
  repository: link.repository,
  number: link.number,
  url: link.url,
  source: link.source,
  ...(link.repositoryWebUrl === undefined ? {} : { repositoryWebUrl: link.repositoryWebUrl }),
});

const watchedPullRequests = (thread: OrchestrationV2AppThread) =>
  threadPullRequestsOf(thread).filter(
    (link) => link.watch !== undefined && link.source !== "stack-dismissed",
  );

/**
 * Asks the agent there to watch again what this thread watched here, for a machine that cannot
 * take the watches over; empty when it watched none.
 */
const rewatchPrompt = (watched: ReadonlyArray<ThreadPullRequestLink>) =>
  watched.length === 0
    ? ""
    : [
        "This thread watched these pull requests on the machine it moved from. Their watches could not move with it, so call watch_pull_request for each of them again:",
        ...watched.map(
          (link) => `- ${link.url}${link.watch?.until === "merged" ? ' (until: "merged")' : ""}`,
        ),
      ].join("\n");

/** Has the agent ask again on a machine too old to take its request along. */
const closeAgainPrompt = (action: "archive" | "settle") =>
  `You asked to ${action} this thread once your turn ends. The request could not move with the thread, so call t3_thread_organize with action "${action}" for it again when your work is done.`;

const WAKE_GRACE_MS = 10_000;
/** How long a mid-turn move looks for a moment between two tool calls before it gives up. */
const MID_TURN_WAIT = "2 minutes";

const HELD_WAKE =
  "The agent's provider failed before it read the result of its background work. Resume the thread here, then move it.";

/** A wake the queue holds after a provider failure runs neither here nor on the other machine. */
const holdsWake = (records: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}) =>
  records.runs.some(
    (run) =>
      run.status === "queued" &&
      run.queueHeld === true &&
      records.messages.some(
        (message) =>
          message.id === run.userMessageId &&
          (message.notification !== undefined || message.delegatedCompletion !== undefined),
      ),
  );

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

const CONTEXT_LEFT_NOTICE =
  " Context attached to earlier messages, such as review comments and terminal excerpts, did not arrive because T3 Code on this machine is older. Ask the user for it if you need it.";

const importTitle = (title: string): string =>
  trimToCodeUnits(title, ORCHESTRATOR_MCP_TITLE_MAX_LENGTH) ||
  // One grapheme can exceed the limit, and the import refuses an empty title.
  title.trim().slice(0, ORCHESTRATOR_MCP_TITLE_MAX_LENGTH).toWellFormed().trimEnd();

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer can omit the group, pin or message context, but must not silently lose the branches.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

// Older peers returned invalid_request for conflicts that prove the thread already landed.
const ALREADY_IMPORTED_REFUSAL = /^This handoff was already imported /;
const NOT_PENDING = "The file must be a pending upload from t3_attachment_prepare_upload.";

const isLegacyWorkspaceRefusal = (message: string) =>
  message === "Only the caller that prepared a pending upload can import it." ||
  message === "The upload was not found. Upload it again." ||
  message === NOT_PENDING ||
  message === "The No project folder could not be unpacked safely." ||
  message ===
    "The destination cannot preserve all file names in this folder. Check for names that differ only by case." ||
  message ===
    "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again." ||
  message.endsWith(
    " is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.",
  ) ||
  message.endsWith(
    " here has commits the handed-off work lacks. Reconcile the branches, then hand off again.",
  );

const decodeUploadInput = Schema.decodeUnknownOption(AttachmentCreateUploadUrlInput);

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "scratch")
      ? "Update T3 Code on the other machine before moving a No project thread."
      : refusesArgument(cause, "subagentBranches")
        ? "Update T3 Code on the other machine before moving a thread with subagent branches."
        : // A lost transport's message ends in retry advice for an agent; a user reads this one.
          isPeerTransportFailure(cause)
          ? cause.diagnosis
          : cause.message,
    cause,
  });

/** The error as an agent hears it: a lost transport also says whether to retry. */
const messageForAgent = ({ message, cause }: ThreadHandoffError) =>
  isPeerTransportFailure(cause) ? cause.message : message;

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
const reportMessages = (summary: string, sections: ReadonlyArray<string>) => {
  const reports = [summary];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const section of sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + 4;
    if (bytes + size > 12_000) {
      reports.push(section);
      bytes = size;
    } else {
      reports[reports.length - 1] += `\n\n${section}`;
      bytes += size;
    }
  }
  return reports;
};

type MoveDestination = Pick<OrchestrationV2ThreadHandoff, "environmentId" | "label">;

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const crypto = yield* Digest.Digest;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const worktreeRestore = yield* ThreadWorktreeRestore;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** The profile the thread runs in, with its label, which the other machine can match by. */
  const profileOf = Effect.fn("ThreadHandoff.profileOf")(function* (
    tags: ReadonlyArray<string> | undefined,
  ) {
    const id = placementProfileOfTags(tags);
    if (id === null) return undefined;
    const label = (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null)))
      ?.placementProfiles[id]?.label;
    return { id, label: label ?? id };
  });

  /** The thread's agent, acting on its own behalf there through the link. */
  const scopeFor = (thread: {
    readonly id: ThreadId;
    readonly providerInstanceId: string;
  }): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `handoff:${thread.id}`,
    thread: {
      threadId: thread.id,
      providerSessionId: `handoff:${thread.id}`,
      providerInstanceId: thread.providerInstanceId as never,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const setHandoff = (
    threadId: ThreadId,
    expected: HandoffState | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    /** The move a clear ends; one that took its place stays. */
    clearing?: string,
    acceptRequestId?: TurnItemId,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? clearing ?? "clear"}:${step}`,
        ),
        threadId,
        expected,
        handoff,
        ...(clearing === undefined ? {} : { clears: clearing }),
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /**
   * Ends a move as failed. An agent whose request the user accepted ended its turn to wait for
   * the move, so it is woken with the reason, as a link request's answer wakes its agent.
   * `agentError` is that reason when it says more than the stored one, which clients show the user.
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expected: HandoffState,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
    agentError = failed.lastError,
    /** Auto stopped the turn for this move, so the agent goes on here instead. */
    stoppedTurn = false,
  ) {
    yield* setHandoff(threadId, expected, failed, "failed");
    yield* Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      });
      const asked = records.turnItems.some(
        (item) =>
          item.type === "handoff_request" &&
          item.acceptedHandoffId === failed.handoffId &&
          item.failure !== undefined,
      );
      if (
        (!asked && !stoppedTurn) ||
        records.thread.archivedAt !== null ||
        records.thread.deletedAt !== null
      ) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(
          `${ThreadManagement.FAILED_MOVE_MESSAGE_ID_PREFIX}${failed.handoffId}`,
        ),
        text: stoppedTurn
          ? `This turn was stopped to move the thread to ${failed.label}, but the move failed: ${agentError} The thread stays here. Continue where you left off.`
          : `The user accepted moving this thread to ${failed.label}, but the move failed: ${agentError} The thread stays here.`,
        notification: {
          source: { kind: "background_task" },
          outcome: "failed",
          summary: `Could not move to ${failed.label}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * The thread's mode there: its own, lowered to the most its link allows. The other
   * environment refuses a broader one outright, which would fail the whole move.
   */
  const modeWithinLink = (environmentId: EnvironmentId, mode: RuntimeMode) =>
    links.get(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((link) =>
        link === undefined ||
        link.access === "read-only" ||
        runtimeModeRank(mode) <= runtimeModeRank(link.access)
          ? mode
          : link.access,
      ),
    );

  const inspectRemoteProject = Effect.fn("ThreadHandoff.inspectRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity reads blank while its cache is cold.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    if (identity === null) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: "Choose the destination project for this thread.",
      } as const;
    }
    const rowsById = new Map<ProjectId, ProjectListRow>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<ProjectListRow>;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const row of page.projects) rowsById.set(row.id, row);
      cursor = page.nextCursor;
    }
    const matches = projectsWithRepository([...rowsById.values()], identity).map(
      ({ id, title, workspaceRoot }): ThreadHandoffProjectChoice => ({ id, title, workspaceRoot }),
    );
    if (matches.length === 1) return { projectId: matches[0]!.id, reason: null } as const;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? `No project there has this repository (${repositoryGroupingKeyOf(identity)}). Add it there first.`
          : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      ...(matches.length > 1 ? { projectChoices: matches } : {}),
    } as const;
  });

  /** The project there with this thread's repository, or the one named. */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const match = yield* inspectRemoteProject(scope, environmentId, projectId);
    if (match.projectId !== null) return match.projectId;
    return yield* new ThreadHandoffError({ reason: "project_required", message: match.reason });
  });

  /**
   * A No project thread's own folder under the No project folder, and where in it the thread
   * works. Null for another project's thread; no `folder` when the thread has none of its own.
   */
  const scratchOf = Effect.fn("ThreadHandoff.scratchOf")(function* (thread: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) {
    if (!(yield* managedFolders.isScratchProject(thread.projectId))) return null;
    const root = yield* projects.getById(thread.projectId).pipe(
      Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
      Effect.orElseSucceed(() => undefined),
    );
    const relative =
      root === undefined || thread.worktreePath === null
        ? ""
        : path.relative(root, thread.worktreePath);
    if (root === undefined || relative === "") return {};
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This thread works outside the No project folder, so it cannot move.",
      });
    }
    const [name = relative, ...rest] = relative.split(path.sep);
    return {
      folder: {
        path: path.join(root, name),
        name,
        ...(rest.length === 0 ? {} : { cwd: rest.join("/") }),
      },
    };
  });

  /**
   * The queue the user's own move takes along: its runs, and the user messages among them that
   * run there in order. Wakes and delegated results belong to this machine and stay behind.
   */
  const queuedWork = (threadId: ThreadId) =>
    threads.getThreadRecords(threadId, ["runs", "messages"], { messageRoles: ["user"] }).pipe(
      Effect.map((records) => {
        const runs = queuedRunsInDeliveryOrder(records);
        const carried = runs.flatMap((run) => {
          const message = records.messages.find((candidate) => candidate.id === run.userMessageId);
          return message === undefined ||
            message.notification !== undefined ||
            message.delegatedCompletion !== undefined
            ? []
            : [message];
        });
        return {
          runIds: runs.map((run) => run.id),
          held: runs.some((run) => run.queueHeld === true),
          messageIds: new Set<string>(runs.map((run) => run.userMessageId)),
          messages: carried.flatMap((message) => {
            const text = message.text.trim().slice(0, 120_000);
            return text === "" && message.attachments.length === 0
              ? []
              : [{ text, attachments: message.attachments }];
          }),
        };
      }),
      Effect.mapError(notFound),
    );

  /** A move that will not happen hands its queue back, unless the user held it. */
  const resumeQueue = (threadId: ThreadId, handoffId: string) =>
    threads.getThreadRecords(threadId, ["runs"]).pipe(
      Effect.flatMap((records) => {
        const queued = records.runs.filter((run) => run.status === "queued");
        if (
          queued.length === 0 ||
          queued.some((run) => run.queueHeld === true) ||
          records.runs.some(ThreadManagement.isActiveRun)
        ) {
          return Effect.void;
        }
        return threads
          .dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`command:handoff:${threadId}:${handoffId}:resume-queue`),
            threadId,
          })
          .pipe(Effect.asVoid);
      }),
      Effect.ignoreCause({ log: true }),
    );

  /** The thread's subagents, newest last, each with the thread it ran in. */
  const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (threadId: ThreadId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
    const listed = yield* Effect.forEach(
      subagents.slice(-MAX_SUBAGENTS_CARRIED),
      (subagent) =>
        (subagent.childThreadId === null
          ? Effect.undefined
          : threads
              .getThreadRecords(
                subagent.childThreadId,
                subagent.result?.trim() ? [] : ["messages"],
                {
                  messageRoles: ["assistant"],
                  recentMessageLimit: 1,
                },
              )
              .pipe(Effect.orElseSucceed(() => undefined))
        ).pipe(
          Effect.map((records) => ({
            subagent,
            child: records?.thread,
            last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
          })),
        ),
      { concurrency: 8 },
    );
    return { listed, unlisted: subagents.length - listed.length };
  });

  /**
   * What the thread's subagents were asked and last reported, and where the work from their
   * own checkouts is now. They stay here, and the agent that continues there cannot ask this
   * machine for them.
   */
  const subagentReports = (
    { listed, unlisted }: Effect.Success<ReturnType<typeof subagentsOf>>,
    extras: ReadonlyArray<HandoffGit.HandoffExtra>,
  ) => {
    if (listed.length === 0 && extras.length === 0) return [];
    const work = new Map(extras.map((extra) => [extra.cwd ?? extra.from, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const source = child?.worktreePath ?? subagent.remoteChild?.returnBranch;
      const moved = source === undefined ? undefined : work.get(source);
      const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
      const where = checkoutReport(moved);
      const task = subagent.prompt.trim();
      const said =
        subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
      const section =
        budget > 0
          ? [
              `## ${heading}`,
              `Task: ${task.slice(0, 2_000)}`,
              ...(where === undefined ? [] : [where]),
              said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
            ].join("\n\n")
          : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ");
      if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
        unfit++;
        continue;
      }
      budget -= section.length;
      listing += section.length + 2;
      sections.push(section);
    }
    const branches = extras.flatMap((extra) =>
      extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
    );
    const missing = extras.flatMap((extra) =>
      extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
    );
    const names = branches.join(", ");
    const summary = [
      "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
      ...(names
        ? [
            names.length <= 4_000
              ? `Branches carried by this move: ${names}.`
              : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
          ]
        : []),
      ...(missing.length
        ? [`${missing.length} previously carried branches did not move this time.`]
        : []),
      ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
    ].join("\n\n");
    const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
    return reportMessages(summary, [...sections, ...missing, ...inventory]);
  };

  /** Who sent a prompt the user did not type, as `destination` can name them. */
  const senderFor = Effect.fnUntraced(function* (
    item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
    destination: MoveDestination,
    titles: Map<ThreadId, string>,
  ) {
    const { createdBy, creationSource, scheduledTaskId, senderThreadId } = item;
    if (createdBy === "user" && scheduledTaskId === undefined) return undefined;
    let from = item.linkedSender;
    if (from === undefined && senderThreadId !== undefined) {
      let title = titles.get(senderThreadId);
      if (title === undefined) {
        // Only a label: clients show a generic name without it.
        const shell = yield* threads
          .getThreadShell(senderThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        title = shell?.title ?? "";
        titles.set(senderThreadId, title);
      }
      from = { environmentId: hereId, threadId: senderThreadId, title };
    }
    const sender: OrchestratorMcpImportedSender = {
      createdBy,
      creationSource,
      ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
      ...(from === undefined
        ? {}
        : from.environmentId === destination.environmentId
          ? { senderThreadId: from.threadId }
          : { linkedSender: { ...from, receiverLabel: destination.label } }),
    };
    return sender;
  });

  /**
   * The conversation the thread shows: with what a fork inherits, without what was rewound or is
   * still queued. The thread there has no runs, so each run's last reply is marked as the one that
   * ended its turn; that keeps the other replies folded under it.
   */
  const shownMessages = Effect.fn("ThreadHandoff.shownMessages")(function* (
    threadId: ThreadId,
    queued: ReadonlySet<string>,
    destination: MoveDestination,
  ) {
    const answeredRuns = new Set<RunId>();
    const newestFirst: Array<OrchestratorMcpImportedMessage> = [];
    const titles = new Map<ThreadId, string>();
    let beforePosition = Number.POSITIVE_INFINITY;
    while (newestFirst.length < 2_000) {
      const page = yield* threads.getTimelinePage(threadId, {
        view: "messages",
        beforePosition,
        limit: 2_000,
      });
      for (const { item } of page.items.toReversed()) {
        if (
          (item.type !== "user_message" && item.type !== "assistant_message") ||
          (item.type === "assistant_message" && item.streaming) ||
          item.text.trim() === "" ||
          queued.has(item.messageId) ||
          // An idle move's entry instructs nothing, and would arrive as a plain message.
          (item.type === "user_message" &&
            item.runId === null &&
            isThreadMoveMessage({ ...item, id: item.messageId }))
        )
          continue;
        const isFinal =
          item.type === "assistant_message" &&
          (item.runId === null ? item.phase === "final_answer" : !answeredRuns.has(item.runId));
        if (isFinal && item.runId !== null) answeredRuns.add(item.runId);
        const context = item.type === "user_message" ? importableContext(item.context) : undefined;
        const sender =
          item.type === "user_message" ? yield* senderFor(item, destination, titles) : undefined;
        newestFirst.push({
          role: item.type === "user_message" ? ("user" as const) : ("assistant" as const),
          text: item.text.slice(0, 200_000),
          createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
          ...(context ? { context } : {}),
          ...(sender ? { sender } : {}),
          ...(isFinal ? { phase: "final_answer" as const } : {}),
        });
      }
      if (!page.hasEarlier) break;
      beforePosition = page.items[0]!.position;
    }
    return newestFirst;
  });

  /** Picks the messages a move carries. Without context, its room goes to older messages. */
  const conversation = (
    threadId: ThreadId,
    queued: ReadonlySet<string>,
    destination: MoveDestination,
    reports: ReadonlyArray<string>,
  ) =>
    shownMessages(threadId, queued, destination).pipe(
      Effect.zipWith(
        DateTime.now,
        (items, now) => (withContext: boolean, notices: ReadonlyArray<string>) => {
          const chunks: Array<OrchestratorMcpImportedMessage> = [...reports, ...notices].map(
            (text) => ({
              role: "assistant",
              text,
              createdAt: DateTime.formatIso(now),
            }),
          );
          const sizeOf = (message: OrchestratorMcpImportedMessage) =>
            Buffer.byteLength(JSON.stringify(message)) + 1;
          let room = 4 * 1024 * 1024 - chunks.reduce((sum, message) => sum + sizeOf(message), 0);
          // Automated prompts can fill a move by themselves. Hold room for the instructions the
          // agent's history protects there: the first and the last the user typed.
          const held = new Set<OrchestratorMcpImportedMessage>();
          if (items.some((item) => item.sender !== undefined)) {
            const typed = (item: OrchestratorMcpImportedMessage) =>
              item.role === "user" &&
              item.sender === undefined &&
              !isCompactionCommandMessage(item);
            for (const item of [items.find(typed), items.findLast(typed)]) {
              if (item === undefined || held.has(item)) continue;
              held.add(item);
              const { context: _context, ...textOnly } = item;
              room -= sizeOf(textOnly);
            }
          }
          let slots = 2_000 - chunks.length - held.size;
          let full = false;
          // Newest first, so recent context outlasts old messages. The cap keeps it from
          // taking the whole conversation's place.
          let contextRoom = 2 * 1024 * 1024;
          const messages: Array<OrchestratorMcpImportedMessage> = [];
          for (const item of items) {
            if (full && !held.has(item)) continue;
            const { context, ...textOnly } = item;
            const textBytes = sizeOf(textOnly);
            if (!held.has(item)) {
              full = slots === 0 || textBytes > room;
              if (full) continue;
              slots -= 1;
              room -= textBytes;
            }
            const contextBytes = context === undefined ? 0 : sizeOf(item) - textBytes;
            if (!withContext || contextBytes > Math.min(room, contextRoom)) {
              messages.push(textOnly);
              continue;
            }
            room -= contextBytes;
            contextRoom -= contextBytes;
            messages.push(item);
          }
          if (chunks.length > 0) {
            // Both import budgets favor recent messages. Keep the last exchange after the reports.
            const user = messages.findIndex((message) => message.role === "user");
            const assistant = messages.findIndex((message) => message.role === "assistant");
            messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
          }
          return messages.reverse();
        },
      ),
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The conversation could not be read.",
            cause,
          }),
      ),
    );

  /** Uploads a file there through its signed upload route; returns its pending attachment id. */
  const upload = Effect.fn("ThreadHandoff.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    file: { readonly upload: AttachmentCreateUploadUrlInput; readonly path: string },
  ) {
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: file.upload,
      })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
        ),
      );
    const bytes = yield* fileSystem.readFile(file.path).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: `${file.upload.name} could not be read.`,
            cause,
          }),
      ),
    );
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, file.upload.mimeType)),
        ),
      )
      .pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- the request error names the signed upload URL
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering mid-upload.",
            }),
        ),
      );
    if (response.status !== 204) {
      // The route answers a refusal with its reason as text.
      const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (HTTP ${response.status})${
          detail === "" ? "." : `: ${detail.slice(0, 300)}`
        }`,
      });
    }
    return prepared.attachmentId;
  });

  type Departing = Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>;
  // Subagent snapshot commits belong to a particular upload. Repacking can change their ids.
  interface Recovery {
    readonly handoffId: string;
    upload?: {
      readonly bundle: NonNullable<Departing["sentBundle"]>;
      readonly extras: ReadonlyArray<HandoffGit.HandoffExtra>;
      readonly lfs: boolean;
    };
  }
  const recovering = new Map<ThreadId, Recovery>();

  /** A queued message's attachment, uploaded there and named as that machine's pending upload. */
  const uploadAttachment = Effect.fn("ThreadHandoff.uploadAttachment")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    attachment: ChatAttachment,
  ) {
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    const input = decodeUploadInput({
      ...(attachment.type === "file" ? { type: "file" } : {}),
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
    });
    if (
      path === null ||
      Option.isNone(input) ||
      (attachment.type !== "image" && attachment.type !== "file")
    ) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: `The queued attachment ${attachment.name} cannot move with the thread.`,
      });
    }
    const id = yield* upload(scope, environmentId, { upload: input.value, path });
    return { ...attachment, id } as ChatAttachment;
  });

  /** Packs a No project thread's folder and uploads its bundles there. */
  const sendScratchFolder = Effect.fn("ThreadHandoff.sendScratchFolder")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    handoffId: string,
    folder: { readonly path: string; readonly name: string; readonly cwd?: string },
    outDir: string,
  ) {
    const packed = yield* git
      .packFolder({ folder: folder.path, handoffId, outDir })
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );
    const send = (bundlePath: string, bundleBytes: number, commit: string) =>
      upload(scope, environmentId, {
        upload: {
          type: "file",
          name: `${commit.slice(0, 12)}.bundle`,
          mimeType: "application/x-git-bundle",
          sizeBytes: bundleBytes,
        },
        path: bundlePath,
      });
    const files =
      packed.files === null
        ? undefined
        : {
            attachmentId: yield* send(
              packed.files.bundlePath,
              packed.files.bundleBytes,
              packed.files.commit,
            ),
            commit: packed.files.commit,
          };
    const checkouts = yield* Effect.forEach(packed.checkouts, ({ path: relative, packed: work }) =>
      send(work.bundlePath, work.bundleBytes, work.snapshot).pipe(
        Effect.map((attachmentId) => ({
          path: relative,
          bundle: { attachmentId, branch: work.branch, tip: work.tip, snapshot: work.snapshot },
          ...(work.baseRemoteUrl === null ? {} : { remoteUrl: work.baseRemoteUrl }),
        })),
      ),
    );
    const sent: OrchestrationV2ThreadHandoffScratchFolder = {
      name: folder.name,
      ...(folder.cwd === undefined ? {} : { cwd: folder.cwd }),
      ...(files === undefined ? {} : { files }),
      checkouts,
    };
    return { sent, lfs: packed.checkouts.some(({ packed: work }) => work.lfs) };
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Departing,
  ) {
    const threadId = thread.id;
    const previous = recovering.get(threadId);
    const recovery: Recovery =
      previous?.handoffId === handoff.handoffId ? previous : { handoffId: handoff.handoffId };
    const stopRecovering = () => {
      if (recovering.get(threadId) === recovery) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    // An earlier send got no answer, so the thread may already be there.
    let mayHaveLanded = uncertain;
    if (uncertain) recovering.set(threadId, recovery);
    const scope = scopeFor(thread);
    let queue: Effect.Success<ReturnType<typeof queuedWork>> | undefined;
    let replaceBundle = false;
    const attempt = Effect.gen(function* () {
      queue = yield* queuedWork(threadId);
      // A No project thread lands in the No project there, with its own folder.
      const scratch = yield* scratchOf(thread);
      const projectId =
        scratch !== null
          ? undefined
          : yield* remoteProject(scope, handoff.environmentId, thread.projectId, handoff.projectId);
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      // Storage cleanup keeps a removed worktree's path and branch so it can come back; a move
      // brings it back too, so the branch's commits travel with the thread.
      if (scratch === null && (handoff.confirmingImport !== true || replaceBundle)) {
        yield* worktreeRestore
          .restore(thread)
          .pipe(
            Effect.mapError(
              (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
            ),
          );
      }
      const cwd = scratch !== null ? undefined : (thread.worktreePath ?? project?.workspaceRoot);
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        cwd === undefined || thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        projectId === undefined || handoff.confirmingImport === true
          ? []
          : taskFolder !== null
            ? taskFolder.repositories.map(({ worktreePath, name }) => ({
                path: worktreePath,
                name,
              }))
            : project !== undefined && cwd === project.workspaceRoot
              ? yield* projectFolders({
                  workspaceRoot: project.workspaceRoot,
                  trackedFolders: project.trackedFolders ?? [],
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                )
              : [];
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const subagents = yield* subagentsOf(threadId);
      const checkouts = new Map<string, string>();
      for (const { child } of subagents.listed.toReversed()) {
        if (
          child?.worktreePath != null &&
          child.worktreePath !== cwd &&
          !checkouts.has(child.worktreePath)
        ) {
          checkouts.set(
            child.worktreePath,
            movedBranch(handoff.handoffId, checkouts.size, child.branch),
          );
        }
      }
      const requested = [
        ...(thread.movedSubagentBranches ?? []).map((branch) => ({ branch })),
        ...[...checkouts].map(([cwd, branch]) => ({ cwd, branch })),
        // What subagents in linked environments sent back is on branches of its own here.
        ...subagents.listed.toReversed().flatMap(({ subagent }, index) => {
          const from = subagent.result === null ? undefined : subagent.remoteChild?.returnBranch;
          return from === undefined
            ? []
            : [{ from, branch: movedBranch(handoff.handoffId, checkouts.size + index, from) }];
        }),
      ];
      // The saved bundle can outlive its checkout. Only extra branches need commit ids
      // missing from the saved state. Confirm those moves before rebuilding their bundle.
      const saved = replaceBundle || recovery.upload ? undefined : handoff.sentBundle;
      const confirmOnly = saved !== undefined && requested.length > 0;
      if (replaceBundle && cwd === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "The checkout for this move is unavailable.",
        });
      }
      const packed =
        projectId === undefined || cwd === undefined || saved || recovery.upload
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId: handoff.handoffId,
                outDir: tempDir,
                trackedFolders,
                extras: requested,
              })
              .pipe(
                // A folder outside git is refused too: moving only the conversation leaves its files behind.
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      if (packed !== undefined) {
        if (replaceBundle) uncertain = true;
        const attachmentId = yield* upload(scope, handoff.environmentId, {
          upload: {
            type: "file",
            name: `${packed.snapshot.slice(0, 12)}.bundle`,
            mimeType: "application/x-git-bundle",
            sizeBytes: packed.bundleBytes,
          },
          path: packed.bundlePath,
        });
        const { branch, tip, snapshot, extras, lfs } = packed;
        recovery.upload = { bundle: { attachmentId, branch, tip, snapshot }, extras, lfs };
      }
      // Save a reusable replacement before import, even on a retry of a failed state write.
      // Bundles with extra branches still need their in-memory snapshot ids.
      if (
        handoff.confirmingImport &&
        recovery.upload?.extras.length === 0 &&
        recovery.upload.bundle.attachmentId !== handoff.sentBundle?.attachmentId
      ) {
        yield* setHandoff(
          threadId,
          "departing",
          { ...handoff, sentBundle: recovery.upload.bundle },
          `replace-bundle:${recovery.upload.bundle.attachmentId}`,
        ).pipe(Effect.uninterruptible);
      }
      // A retry sends the folder again, or confirms with what it sent when the folder is gone since.
      const sentScratch =
        scratch?.folder === undefined
          ? undefined
          : yield* sendScratchFolder(
              scope,
              handoff.environmentId,
              handoff.handoffId,
              scratch.folder,
              tempDir,
            ).pipe(
              Effect.catch((error) =>
                handoff.sentScratch === undefined ? Effect.fail(error) : Effect.undefined,
              ),
            );
      const folder = sentScratch?.sent ?? handoff.sentScratch;
      const queuedMessages = yield* Effect.forEach(queue.messages, (message) =>
        Effect.forEach(message.attachments, (attachment) =>
          uploadAttachment(scope, handoff.environmentId, attachment),
        ).pipe(Effect.map((attachments) => ({ text: message.text, attachments }))),
      );
      const bundle =
        recovery.upload?.bundle ??
        (confirmOnly ? { ...saved, attachmentId: "confirm-only" } : saved);
      const extras = recovery.upload?.extras ?? [];
      const subagentBranches = extras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const continuation =
        handoff.continuationPrompt ??
        (bundle === undefined && folder === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      const watched = watchedPullRequests(thread);
      const lfsNotice = saved
        ? ` If the moved checkout or its subagent branches contain Git LFS pointers, follow this guidance. ${LFS_DOWNLOAD_GUIDANCE}`
        : recovery.upload?.lfs || sentScratch?.lfs
          ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : extras.some((extra) => extra.commit !== null && extra.lfs)
            ? ` Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
            : "";
      const messagesToMove = yield* conversation(
        threadId,
        queue.messageIds,
        handoff,
        subagentReports(subagents, extras),
      );
      const messagesWith = (withContext: boolean) => {
        const notice = lfsNotice + (withContext ? "" : CONTEXT_LEFT_NOTICE);
        // An idle move starts no turn there, so its notices arrive as a message instead.
        return messagesToMove(
          withContext,
          handoff.idle === true && notice !== "" ? [notice.trim()] : [],
        );
      };
      const importArgs = {
        source: {
          environmentId: hereId,
          threadId,
          handoffId: handoff.handoffId,
        },
        ...(projectId === undefined
          ? { scratch: folder === undefined ? {} : { folder } }
          : { projectId }),
        title: importTitle(thread.title),
        modelSelection: thread.modelSelection,
        runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
        interactionMode: thread.interactionMode,
        messages: messagesWith(true),
        ...(queuedMessages.length === 0 ? {} : { queuedMessages }),
        ...(queuedMessages.length > 0 && queue.held ? { queuedMessagesHeld: true as const } : {}),
        // Auto moves it, so turning Auto off for the next machine moves it again. A user's
        // move pins it where it lands.
        ...(handoff.autoPlaced === true ? { autoPlaced: true as const } : {}),
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
        ...(bundle === undefined ? {} : { bundle }),
      };
      // Only an agent's own request carries on there; a move of an idle thread stays idle,
      // unless its watches or its close could not move with it, so its agent asks again.
      const continuing = (reminder: string, notice: string) =>
        handoff.idle === true
          ? reminder === ""
            ? {}
            : { continuationPrompt: reminder }
          : {
              continuationPrompt:
                continuation.slice(0, 120_000 - notice.length - reminder.length - 1) +
                notice +
                (reminder === "" ? "" : `\n${reminder}`),
            };
      const importWith = (
        args: typeof importArgs & {
          readonly continuationPrompt?: string;
          readonly group?: ThreadGroup;
          readonly pin?: OrchestratorMcpThreadImportInput["pin"];
          readonly pullRequests?: ReadonlyArray<ImportedPullRequest>;
          readonly pullRequestWatches?: OrchestratorMcpThreadImportInput["pullRequestWatches"];
          readonly closeAfterTurn?: OrchestratorMcpThreadImportInput["closeAfterTurn"];
          readonly messageContext?: OrchestratorMcpThreadImportInput["messageContext"];
        },
      ) =>
        forwarding.call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, args);
      const group = thread.group;
      // The import takes at most 200; the newest links matter most.
      const sent = threadPullRequestsOf(thread).slice(-200);
      const pullRequests = sent.map(importedPullRequest);
      const pullRequestWatches = watched.flatMap((link) =>
        link.watch !== undefined && sent.includes(link)
          ? [
              {
                host: link.host,
                repository: link.repository,
                number: link.number,
                watch: link.watch,
              },
            ]
          : [],
      );
      // An older machine there refuses arguments it does not know; the thread still moves without them.
      const placementProfile = yield* profileOf(thread.tags);
      const closeAfterTurn = yield* threads
        .closeRequested(threadId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("thread-handoff.close-request-lost", { threadId, cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      const optional = {
        ...(group ? { group } : {}),
        ...(thread.pinnedAt
          ? { pin: { pinnedAt: thread.pinnedAt, orderKey: thread.pinOrderKey ?? null } }
          : {}),
        ...(placementProfile === undefined ? {} : { placementProfile }),
        ...(pullRequests.length === 0 ? {} : { pullRequests }),
        ...(pullRequestWatches.length === 0 ? {} : { pullRequestWatches }),
        ...(closeAfterTurn === undefined ? {} : { closeAfterTurn }),
        ...(importArgs.messages.some((message) => message.context)
          ? { messageContext: true as const }
          : {}),
      };
      const importOmitting = (
        omitted: ReadonlyArray<keyof typeof optional>,
      ): ReturnType<typeof importWith> => {
        const kept = Object.fromEntries(
          Object.entries(optional).filter(
            ([key]) => !omitted.includes(key as keyof typeof optional),
          ),
        ) as Partial<typeof optional>;
        const rewatch = rewatchPrompt(
          kept.pullRequestWatches === undefined
            ? watched
            : watched.filter((link) => !sent.includes(link)),
        );
        const reminder = [
          rewatch,
          closeAfterTurn === undefined || kept.closeAfterTurn !== undefined
            ? ""
            : closeAgainPrompt(closeAfterTurn),
        ]
          .filter((part) => part !== "")
          .join("\n");
        const contextStays = omitted.includes("messageContext");
        return importWith({
          ...importArgs,
          ...(contextStays ? { messages: messagesWith(false) } : {}),
          ...continuing(reminder, lfsNotice + (contextStays ? CONTEXT_LEFT_NOTICE : "")),
          ...kept,
        }).pipe(
          Effect.catch((error) => {
            const refused = (Object.keys(kept) as Array<keyof typeof optional>).filter((key) =>
              refusesArgument(error, key),
            );
            return refused.length === 0 ||
              refusesArgument(error, "subagentBranches") ||
              refusesArgument(error, "scratch")
              ? Effect.fail(error)
              : importOmitting([...omitted, ...refused]);
          }),
        );
      };
      const sendImport = importOmitting([]);
      // Older importers treated a failed shell lookup as absence. Their workspace
      // refusals need an independent read of this exact move before releasing the source.
      const importThere = sendImport.pipe(
        Effect.catchIf(
          (failure) =>
            mayHaveLanded &&
            failure.code === "invalid_request" &&
            !ALREADY_IMPORTED_REFUSAL.test(failure.message),
          (failure) =>
            Effect.gen(function* () {
              // Git and submodule failures have variable messages. A non-pending id
              // can confirm an import but cannot prepare a new checkout.
              if (!isLegacyWorkspaceRefusal(failure.message)) {
                if (!bundle) return yield* failure;
                const probe = yield* Effect.result(
                  importWith({
                    ...importArgs,
                    bundle: { ...bundle, attachmentId: "confirm-only" },
                  }),
                );
                if (probe._tag === "Success") return probe.success;
                if (
                  probe.failure.code !== "invalid_request" ||
                  probe.failure.message !== NOT_PENDING
                )
                  return yield* failure;
              }
              const id = yield* importedThreadId(crypto, importArgs.source);
              const read = yield* Effect.result(
                forwarding.readThread(scope, handoff.environmentId, {
                  threadId: id,
                  limit: 1,
                  runLimit: 1,
                }),
              );
              const missing =
                read._tag === "Failure" &&
                read.failure.code === "thread_not_found" &&
                read.failure.message === `Thread ${id} is no longer available.`;
              return yield* new OrchestratorMcpFailure({
                code: missing ? "thread_not_found" : "orchestration_error",
                message: failure.message,
              });
            }),
        ),
      );
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          "departing",
          {
            ...handoff,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
            ...(folder === undefined ? {} : { sentScratch: folder }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, recovery))),
          Effect.uninterruptible,
        );
      }
      const sendOrResend = Effect.gen(function* () {
        const first = yield* Effect.result(importThere);
        if (first._tag === "Success" || first.failure.code !== "orchestration_error") return first;
        mayHaveLanded = true;
        const second = yield* Effect.result(importThere);
        return second._tag === "Failure" && second.failure.code === "orchestration_error"
          ? first
          : second;
      });
      const reply = yield* sendOrResend;
      if (reply._tag === "Success") return reply.success;
      if (
        bundle !== undefined &&
        (reply.failure.code === "thread_not_found" || reply.failure.code === "invalid_request") &&
        (confirmOnly
          ? reply.failure.message ===
            "The file must be a pending upload from t3_attachment_prepare_upload."
          : reply.failure.message === UPLOAD_OWNER_REFUSAL ||
            reply.failure.message === "The upload was not found. Upload it again.")
      ) {
        delete recovery.upload;
        // Only a confirmed miss lets a missing checkout end the move. A second
        // lost upload stays scheduled until the next sweep.
        uncertain =
          replaceBundle || !handoff.confirmingImport || reply.failure.code !== "thread_not_found";
        replaceBundle = true;
        return yield* fromRemote(reply.failure);
      }
      if (folder !== undefined && reply.failure.message === UPLOAD_OWNER_REFUSAL) {
        // The receiver forgets pending upload owners on restart. The next sweep sends the folder
        // again; only a confirmed miss on that retry ends the move.
        uncertain = handoff.confirmingImport !== true || reply.failure.code !== "thread_not_found";
        return yield* fromRemote(reply.failure);
      }
      // On retry even a peer's invalid_request can precede the import lookup.
      uncertain =
        ALREADY_IMPORTED_REFUSAL.test(reply.failure.message) ||
        (mayHaveLanded && reply.failure.code !== "thread_not_found");
      return yield* fromRemote(reply.failure);
    }).pipe(Effect.scoped, Effect.result);
    let result = yield* attempt;
    // Replace once per sweep. On the initial send the next sweep must read the persisted fence.
    if (replaceBundle && handoff.confirmingImport) {
      result = yield* attempt;
    }
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* failMove(
        threadId,
        "departing",
        {
          state: "failed",
          handoffId: handoff.handoffId,
          environmentId: handoff.environmentId,
          label: handoff.label,
          lastError: result.failure.message,
        },
        messageForAgent(result.failure),
        // A retry confirms an import that may have landed, so the agent may already go on there.
        handoff.autoPlaced === true && handoff.idle !== true && handoff.confirmingImport !== true,
      );
      stopRecovering();
      yield* resumeQueue(threadId, handoff.handoffId);
      return yield* result.failure;
    }
    // Those messages run there now; this copy only reads.
    yield* Effect.forEach(
      queue?.runIds ?? [],
      (runId) =>
        threads
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`command:handoff:${threadId}:${handoff.handoffId}:${runId}`),
            threadId,
            runId,
          })
          .pipe(Effect.ignoreCause({ log: true })),
      { discard: true },
    );
    // They are watched there now; a watch here would wake a copy that only reads.
    yield* Effect.forEach(
      watchedPullRequests(thread),
      (link) =>
        threads
          .dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(
              `command:handoff:${threadId}:${handoff.handoffId}:unwatch:${link.host}/${link.repository}#${link.number}`,
            ),
            threadId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            watching: false,
          })
          .pipe(Effect.ignoreCause({ log: true })),
      { discard: true },
    );
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* setHandoff(threadId, "departing", departed, "departed");
    stopRecovering();
    // Either upload may have landed before a reply was lost. Only now can we discard the other.
    const original = handoff.sentBundle?.attachmentId;
    const rebuilt = recovery.upload?.bundle.attachmentId;
    if (original && rebuilt && original !== rebuilt) {
      for (const attachmentId of result.success.created ? [original] : [original, rebuilt]) {
        yield* forwarding
          .call(scope, AttachmentToolkit.tools.t3_attachment_discard, handoff.environmentId, {
            attachmentId,
          })
          .pipe(Effect.ignore, Effect.forkIn(handoffs));
      }
    }
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") {
      recovering.delete(threadId);
      return handoff;
    }
    const { handoffId } = handoff;
    if (departing.has(handoffId)) return undefined;
    departing.add(handoffId);
    return yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(Effect.sync(() => departing.delete(handoffId))),
    );
  });

  /**
   * Work its turn waits on, such as a background subagent or a command the agent awaits, still
   * changes the checkout and wakes the agent, so a move waits it out as it waits out the turn.
   * A pull request watch moves with the thread instead.
   */
  const workHoldsMove = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map((shell) =>
        backgroundWorkHoldsCompletion(
          (shell?.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

  // Moves held by such work: null while it runs, then when a check first found it ended. The
  // turn that work wakes can start a little after it ends, so the move waits a while longer.
  const heldByWork = new Map<ThreadId, number | null>();
  const waitsOnWork = Effect.fn("ThreadHandoff.waitsOnWork")(function* (threadId: ThreadId) {
    if (yield* workHoldsMove(threadId)) {
      heldByWork.set(threadId, null);
      return true;
    }
    if (!heldByWork.has(threadId)) return false;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const endedAt = heldByWork.get(threadId) ?? now;
    if (now - endedAt < WAKE_GRACE_MS) {
      heldByWork.set(threadId, endedAt);
      return true;
    }
    heldByWork.delete(threadId);
    return false;
  });

  // A worktree storage cleanup removed: the move restores it before packing.
  const restorableWorktree = (thread: OrchestrationV2AppThread) =>
    thread.worktreePath === null || thread.branch === null
      ? Effect.succeed(false)
      : fileSystem.exists(thread.worktreePath).pipe(
          Effect.map((exists) => !exists),
          Effect.orElseSucceed(() => false),
        );

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId) {
      const records = yield* threads.getThreadRecords(threadId, []).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "not_found",
              message: "The thread was not found.",
              cause,
            }),
        ),
      );
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
        ),
      );
      const cwd =
        records.thread.worktreePath ??
        (yield* projects.getById(records.thread.projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        ));
      // A No project thread takes its own folder to the No project there; no project to match.
      const scratchFolder = yield* Effect.result(scratchOf(records.thread));
      const scratchReason =
        scratchFolder._tag === "Failure"
          ? scratchFolder.failure.message
          : scratchFolder.success === null
            ? undefined
            : null;
      // The move would refuse it once accepted, so no destination is offered.
      const notGit =
        scratchReason === undefined &&
        cwd !== undefined &&
        !(yield* git.canPack(cwd)) &&
        !(yield* restorableWorktree(records.thread));
      const options = yield* Effect.forEach(
        listed,
        (link) =>
          Effect.gen(function* () {
            const destination = { environmentId: link.environmentId, label: link.label };
            if (link.status !== "reachable" || link.access === "read-only") {
              return {
                ...destination,
                projectId: null,
                reason:
                  link.status === "expired"
                    ? "The link expired."
                    : link.status !== "reachable"
                      ? "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            if (scratchReason !== undefined) {
              return { ...destination, projectId: null, reason: scratchReason };
            }
            if (notGit) {
              return {
                ...destination,
                projectId: null,
                reason:
                  "This thread's folder is not a Git repository with a commit, so it cannot move.",
              };
            }
            return yield* inspectRemoteProject(
              scopeFor(records.thread),
              link.environmentId,
              records.thread.projectId,
            ).pipe(
              Effect.map((match) => ({ ...destination, ...match })),
              Effect.catch((error) =>
                Effect.succeed({ ...destination, projectId: null, reason: error.message }),
              ),
            );
          }),
        { concurrency: 4 },
      );
      // It needs no project there, so a machine still to be linked asks for none.
      return { options, scratch: scratchReason === null };
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const requestCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "handoff_request" && item.runId !== null && item.nodeId !== null
              ? [{ ...item, runId: item.runId, nodeId: item.nodeId }]
              : [],
          ),
        ),
        Effect.mapError(notFound),
      );
  type RequestCard = Effect.Success<ReturnType<typeof requestCards>>[number];

  const recordRequest = (
    card: Pick<
      RequestCard,
      "id" | "threadId" | "runId" | "nodeId" | "environmentId" | "label" | "projectId"
    > & { readonly continuationPrompt?: string | undefined },
    handoffStatus: RequestCard["handoffStatus"],
  ) =>
    threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:${handoffStatus}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        ...(card.projectId === undefined ? {} : { projectId: card.projectId }),
        ...(card.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        handoffStatus,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** Ends requests still open, which a newer request or a move by other means replaces. */
  const closeOpenRequests = (threadId: ThreadId) =>
    requestCards(threadId).pipe(
      Effect.flatMap((cards) =>
        Effect.forEach(
          cards.filter((card) => card.handoffStatus === "pending"),
          (card) => recordRequest(card, "cancelled"),
          { discard: true },
        ),
      ),
    );

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (scope, input) {
      if (scope.thread === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Only an agent running in a T3 thread can ask to move it.",
        });
      }
      if (
        input.environmentId === hereId ||
        (input.environmentId === undefined && input.projectId !== undefined)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message:
            "This tool only moves threads to another machine; projectId needs that machine's environmentId. To change the project on this machine, tell the user to choose Move to project… from the thread's menu once your turn ends. Side chats and subagents cannot change projects.",
        });
      }
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // The card belongs to the turn that asks, as a link or secret request does.
      const run = ThreadManagement.latestActiveRun(records);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Asking to move a thread requires an active run of that thread's own agent.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : yield* links.get(input.environmentId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const suggestion =
        input.environmentId === undefined
          ? {}
          : {
              environmentId: input.environmentId,
              ...(suggested === undefined ? {} : { label: suggested.label }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            };
      yield* closeOpenRequests(threadId);
      yield* recordRequest(
        {
          id: TurnItemId.make(
            `turn-item:handoff-request:${(yield* random.uuidV4()).replaceAll("-", "")}`,
          ),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          ...suggestion,
          continuationPrompt: input.continuationPrompt,
        },
        "pending",
      );
      return suggestion;
    },
  );

  /**
   * Stops the turn `runId` for a mid-turn move right after one of its tool calls ends, when the model has
   * written nothing yet that a stop would lose. The orchestrator refuses while other work is open,
   * and the next tool call to end tries again. It records the move together with the stop, so one
   * that finds no such moment in time leaves nothing behind. Returns whether it stopped the run.
   */
  const stopBetweenToolCalls = Effect.fn("ThreadHandoff.stopBetweenToolCalls")(function* (
    threadId: ThreadId,
    runId: RunId,
    move: OrchestrationV2PendingThreadHandoff,
  ) {
    // Read before the run, so a run that ends in between is seen to end.
    const afterSequence = yield* threads.getThreadEventSequence(threadId);
    const { thread, runs, providerThreads } = yield* threads.getThreadRecords(threadId, [
      "runs",
      "providerThreads",
    ]);
    const active = runs.some((run) => run.id === runId && ThreadManagement.isActiveRun(run));
    // The thread's shell leaves these out while a turn runs. Stopping would lose them.
    const background = providerThreads.some(
      (owner) => (owner.pendingBackgroundTasks ?? []).length > 0,
    );
    if (!active || background) return false;
    const end = yield* threads.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
      Stream.mapEffect(({ event, sequence }) => {
        if (event.type === "run.updated") {
          return Effect.succeed(
            event.payload.id === runId && event.payload.completedAt !== null
              ? ("over" as const)
              : undefined,
          );
        }
        if (
          event.type !== "turn-item.updated" ||
          event.payload.runId !== runId ||
          event.payload.completedAt === null ||
          !isToolCall(event.payload.type)
        ) {
          return Effect.undefined;
        }
        return threads
          .interruptThread({
            projectId: thread.projectId,
            commandId: CommandId.make(
              `command:handoff:${threadId}:${move.handoffId}:stop-turn:${sequence}`,
            ),
            threadId,
            runId,
            reason: RUN_STOPPED_TO_MOVE_REASON,
            forMove: move,
          })
          .pipe(
            Effect.map(({ type }) =>
              type === "interrupt_requested" ? ("stopped" as const) : ("over" as const),
            ),
            Effect.orElseSucceed(() => undefined),
            // Running out of time must not report a stop that commits as one that did not.
            Effect.uninterruptible,
          );
      }),
      Stream.filter((end) => end !== undefined),
      Stream.runHead,
      Effect.timeoutOption(MID_TURN_WAIT),
      Effect.map((result) => Option.getOrUndefined(Option.flatten(result))),
    );
    if (end !== undefined) return end === "stopped";
    const { thread: now } = yield* threads.getThreadRecords(threadId, []);
    return now.handoff?.handoffId === move.handoffId;
  });

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs", "messages"], { messageRoles: ["user"] })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (holdsWake(records)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: HELD_WAKE });
      }
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
          refusal: "moving",
        });
      }
      const request =
        input.turnItemId === undefined
          ? undefined
          : (yield* requestCards(input.threadId)).find((card) => card.id === input.turnItemId);
      if (input.turnItemId !== undefined && request?.handoffStatus !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This request to move the thread was already answered.",
        });
      }
      const activeRun = records.runs.find(ThreadManagement.isActiveRun);
      if (input.midTurn === true) {
        if (input.autoPlaced !== true || thread.autoPlaced !== true) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Auto machine selection no longer manages this thread.",
          });
        }
        const shell = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(notFound));
        if (activeRun === undefined || (shell?.runningSubagentCount ?? 0) > 0) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This thread has no turn of its own to move now.",
            refusal: "busy",
          });
        }
      }
      const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (link === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "That environment is not linked.",
        });
      }
      // The project the agent named holds only for the machine it suggested.
      const projectHint =
        input.projectId ??
        (request?.environmentId === input.environmentId ? request.projectId : undefined);
      // Resolved once and kept, so a restart mid-move lands in the same project. A No project
      // thread lands in the No project there.
      const projectId =
        (yield* scratchOf(thread)) !== null
          ? undefined
          : yield* remoteProject(
              scopeFor(thread),
              input.environmentId,
              thread.projectId,
              projectHint,
            );
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      // The user's own move takes queued messages along; an agent's request waits them out.
      const busy =
        records.runs.some(
          (run) =>
            ThreadManagement.isActiveRun(run) || (request !== undefined && run.status === "queued"),
        ) || (yield* waitsOnWork(input.threadId));
      const autoPlaced =
        input.autoPlaced === true && thread.autoPlaced === true
          ? { autoPlaced: true as const }
          : {};
      const base = {
        handoffId,
        environmentId: input.environmentId,
        label: link.label,
        ...(projectId === undefined ? {} : { projectId }),
        ...(request?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: request.continuationPrompt }),
      };
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        if (input.midTurn === true && activeRun !== undefined) {
          const move = { state: "pending" as const, ...base, ...autoPlaced, idle: true as const };
          const stopped = yield* stopBetweenToolCalls(input.threadId, activeRun.id, move).pipe(
            Effect.mapError(notFound),
          );
          if (stopped) {
            yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
            return move;
          }
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This thread's turn cannot be stopped without losing work.",
            refusal: "busy",
          });
        }
        if (busy) {
          // It moves once the turn ends, as a model picked mid-turn applies from the next one.
          const pending: OrchestrationV2ThreadHandoff =
            request === undefined
              ? { state: "pending", ...base, ...autoPlaced, idle: true }
              : { state: "pending", ...base, acceptedAt: DateTime.formatIso(yield* DateTime.now) };
          yield* setHandoff(input.threadId, current, pending, "pending", undefined, request?.id);
          if (request === undefined) {
            yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
          }
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          if (settled.thread.handoff === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "A message sent in the meantime keeps this thread here.",
            });
          }
          return settled.thread.handoff;
        }
        const moving: OrchestrationV2ThreadHandoff = {
          state: "departing",
          ...base,
          ...autoPlaced,
          // Only an agent's own request carries on there; a move of an idle thread stays idle.
          ...(request === undefined ? { idle: true as const } : {}),
        };
        yield* setHandoff(input.threadId, current, moving, "departing", undefined, request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        return (yield* depart(input.threadId)) ?? moving;
      }).pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join));
    },
  );

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (input) {
      if (input.turnItemId !== undefined) {
        const request = (yield* requestCards(input.threadId)).find(
          (card) => card.id === input.turnItemId,
        );
        if (request?.handoffStatus !== "pending") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This request to move the thread was already answered.",
          });
        }
        return yield* recordRequest(request, "declined");
      }
      const { thread } = yield* threads
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      if (
        (handoff?.state !== "pending" && handoff?.state !== "failed") ||
        (input.handoffId !== undefined && handoff.handoffId !== input.handoffId)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      yield* setHandoff(
        input.threadId,
        handoff.state,
        null,
        handoff.state === "failed" ? "dismiss" : "cancel",
        handoff.handoffId,
      );
    },
  );

  const adopt: ThreadHandoff["Service"]["adopt"] = Effect.fn("ThreadHandoff.adopt")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (!isMovedThreadId(thread.id) || thread.linkOrigin === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread was not moved here from a linked environment.",
        });
      }
      yield* threads
        .dispatch({
          type: "thread.link-origin.adopt",
          commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
          threadId,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
          ),
        );
    },
  );

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (shell.thread.handoff?.state !== "pending") heldByWork.delete(threadId);
      if (shell.thread.handoff === undefined) return;
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        if (records.runs.some(ThreadManagement.isActiveRun)) return;
        // Someone wrote after the user accepted, steered into the turn or queued
        // after it: new instructions win. That is the user, or an agent the
        // user works through, such as an orchestrator.
        const asked =
          (handoff.acceptedAt === undefined
            ? undefined
            : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
          records.runs.at(-1)?.requestedAt;
        // The work a move waits out wakes the agent when it ends; that is no new instruction.
        const wakes = new Set(
          records.messages
            .filter(
              (message) =>
                message.notification !== undefined || message.delegatedCompletion !== undefined,
            )
            .map((message) => message.id),
        );
        if (holdsWake(records)) {
          yield* failMove(threadId, "pending", {
            state: "failed",
            handoffId: handoff.handoffId,
            environmentId: handoff.environmentId,
            label: handoff.label,
            lastError: HELD_WAKE,
          });
          return;
        }
        const writtenSince = records.messages.some(
          (message) =>
            !wakes.has(message.id) &&
            asked !== undefined &&
            DateTime.isGreaterThan(message.createdAt, asked),
        );
        if (
          handoff.idle !== true &&
          (writtenSince ||
            records.runs.some((run) => run.status === "queued" && !wakes.has(run.userMessageId)))
        ) {
          yield* setHandoff(threadId, "pending", null, "cancel-by-user", handoff.handoffId);
          return;
        }
        // A wake queued for the work it waited out runs here first; see startNextQueuedRun. The
        // queue may hold it only after this read, so the move checks again.
        if (records.runs.some((run) => run.status === "queued" && wakes.has(run.userMessageId))) {
          heldByWork.set(threadId, null);
          return;
        }
        // The turn ended before the agent read a message sent into it. The queue takes it next, or
        // the agent is told it was dropped, and only then can it go along.
        const { turnItems: unread } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
          turnItemStatuses: ["pending"],
          messageRoles: [],
        });
        if (
          unread.some(
            (item) =>
              item.type === "user_message" &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
          )
        ) {
          heldByWork.set(threadId, null);
          return;
        }
        if (yield* waitsOnWork(threadId)) return;
        const { acceptedAt: _accepted, ...pending } = handoff;
        const moving = { ...pending, state: "departing" as const };
        const leave = setHandoff(threadId, "pending", moving, "departing");
        if (moving.autoPlaced === true && moving.idle === true) {
          // The orchestrator refuses to go on there unless Auto's own stop ended the turn.
          // Queued messages go along instead and start the next turn there themselves.
          const { idle: _idle, ...goingOn } = moving;
          yield* setHandoff(threadId, "pending", goingOn, "departing-to-go-on").pipe(
            Effect.catch(() => leave),
          );
        } else {
          yield* leave;
        }
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getPendingHandoffSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.getOrUndefined(snapshot)?.threadIds ?? [],
          (threadId) => settle(threadId).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        // Turns that ended from the snapshot on, during that sweep included, still settle.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamReactorEvents("lifecycle"),
          onSome: ({ snapshotSequence }) =>
            threads.streamReactorEvents("lifecycle", snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filter(
            (event) =>
              (event.type === "run.updated" &&
                ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                  event.payload.status,
                )) ||
              // The sweep above skips archived threads, so their moves resume once unarchived.
              event.type === "thread.unarchived",
          ),
          Stream.map((event) => event.threadId),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...recovering.keys()])),
            ),
          ),
          // Work ending moves no run, so moves waiting on it check again soon.
          Stream.merge(
            Stream.tick("5 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...heldByWork.keys()])),
            ),
          ),
          // Each thread settles on its own fiber: one stalled move must not hold up the others.
          Stream.runForEach((threadId) => settle(threadId).pipe(Effect.forkIn(handoffs))),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({ options, propose, start, cancel, adopt, start_, settle });
});

export const layer = Layer.effect(ThreadHandoff, make);
