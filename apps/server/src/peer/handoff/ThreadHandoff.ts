import {
  type ChatAttachment,
  CommandId,
  type EnvironmentId,
  isMovedThreadId,
  isProviderSendTurnSupportedImageMimeType,
  linkOriginIsFenced,
  MessageId,
  NOISE_HTTP_MAX_REQUEST_BYTES,
  type OrchestratorMcpFailure,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  ThreadHandoffError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  type RuntimeMode,
  type ThreadGroup,
  type ThreadHandoffOption,
  type ThreadHandoffProjectChoice,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { describeDraftContext } from "@t3tools/shared/composerContextReferences";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import { routineSpan } from "@t3tools/shared/observability";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import { cancelledBeforeStart } from "../../orchestration-v2/RestartBackgroundNote.ts";
import { contextBoundaryOrdinal } from "../../orchestration-v2/contextBoundary.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { PeerTrust } from "../noiseTrust.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

/** The destination's import schema takes at most 2,000 messages and 4 MiB of history. */
const MAX_IMPORTED_MESSAGES = 2_000;
const MAX_IMPORTED_BYTES = 4 * 1024 * 1024;
/** A message is cut here so its marker keeps it under the schema's 200,000-character limit. */
const MAX_IMPORTED_MESSAGE_CHARS = 190_000;
/** The import schema caps one message's attachments; extras become a note in its text. */
const MAX_IMPORTED_MESSAGE_ATTACHMENTS = 20;
const TRUNCATED_MESSAGE_SUFFIX = "\n\n[… truncated during thread move]";
const OMITTED_HISTORY_PREFIX = "[Earlier conversation history omitted to fit transfer limit]\n\n";
/** All attachments one move carries; a provider turn's own limit. */
const MAX_MOVE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_CONFIRM_IMPORT_ATTEMPTS = 5;
const UPLOAD_RETRY_DELAYS_MS = [500, 1500] as const;
const RETRYABLE_UPLOAD_STATUSES = new Set([502, 503, 504, 524]);
const NOISE_UPLOAD_LIMIT_MESSAGE =
  "The encrypted link to that machine cannot carry a single upload over 20 MiB, and this thread's git work is larger. Push the thread's branch to the remote, then move it again.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and git work. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments with a project of its repository. */
    readonly options: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadHandoffOption>, ThreadHandoffError>;
    /**
     * The deterministic local reason this thread cannot move, checked before asking any
     * linked machine. A running turn is not one: an accepted request waits for it to end.
     */
    readonly preflight: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly blockedReason?: string }, ThreadHandoffError>;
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
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /** Declines the request `turnItemId`, or cancels a move still waiting for its turn to end. */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      /** Limits it to that move, so a stale dismiss cannot end a newer one. */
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

/** A failure the other environment reported, carried as the move's own. */
const STILL_FENCED =
  "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on.";

const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them and move it: it brings their reports and, where it can, the files they changed so far.";

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `t3code/moved/${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer can omit the group, but must not silently lose the branches.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

type ImportedAttachment = NonNullable<OrchestratorMcpImportedMessage["attachments"]>[number];

const importedMessageBytes = (message: OrchestratorMcpImportedMessage) =>
  Buffer.byteLength(JSON.stringify(message)) + 1;

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "subagentBranches")
      ? "Update T3 Code on the other machine before moving a thread with subagent branches."
      : cause.message,
    cause,
  });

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

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* PeerLinks.peerHttpClient.pipe(Effect.map(HttpClient.withScope));
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const trust = yield* PeerTrust;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** A peer address served over the encrypted transport, which caps one request at 20 MiB. */
  const uploadGoesOverNoise = (url: string) => {
    if (trust === null) return false;
    const origin = URL.parse(url)?.origin;
    return origin !== undefined && trust.peers.some((peer) => peer.origin === origin);
  };

  const requireSingleWorkspace = Effect.fn("ThreadHandoff.requireSingleWorkspace")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if ((thread.workspace?.resources.length ?? 0) > 1) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Moving threads with multiple repositories is not supported.",
      });
    }
    if ((thread.workspace?.bindings.length ?? 0) > 1) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "Moving threads with multiple workspace roots is not supported.",
      });
    }
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The project could not be read.",
            cause,
          }),
      ),
    );
    if (project === undefined) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "The project no longer exists.",
      });
    }
    const folders = yield* projectFolders({
      workspaceRoot: project.workspaceRoot,
      trackedFolders: project.trackedFolders ?? [],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (folders.length > 0) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message:
          "Moving threads with multiple repositories or additional project folders is not supported.",
      });
    }
    return project;
  });

  /** The checkout a move would pack: the thread's working directory, or its project's root. */
  const checkoutPath = (thread: OrchestrationV2AppThread, workspaceRoot: string | undefined) =>
    thread.workspace?.bindings.find((binding) => binding.rootId === thread.workspace?.primaryRootId)
      ?.executionPath ??
    thread.worktreePath ??
    workspaceRoot;

  /** Where the thread's project sits within its repository; blank when it cannot be read. */
  const localProjectSubpath = Effect.fn("ThreadHandoff.localProjectSubpath")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    const project = yield* projects.getById(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const cwd = checkoutPath(thread, project?.workspaceRoot);
    if (cwd === undefined) return "";
    return yield* git.inspectCheckout(cwd).pipe(
      Effect.map((checkout) => checkout.projectSubpath),
      Effect.orElseSucceed(() => ""),
    );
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
    /** The move a clear ends, so clearing a later one is its own command. */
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
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expected: HandoffState,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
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
      if (!asked || records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(`message:handoff-failed:${failed.handoffId}`),
        text: `The user accepted moving this thread to ${failed.label}, but the move failed: ${failed.lastError} The thread stays here.`,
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
    const key =
      here === undefined
        ? undefined
        : (yield* repositoryIdentities.resolve(here.workspaceRoot))?.canonicalKey;
    if (key === undefined) {
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: "Choose the destination project for this thread.",
      } as const;
    }
    const matchesById = new Map<ProjectId, ThreadHandoffProjectChoice>();
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page: {
        readonly projects: ReadonlyArray<
          ThreadHandoffProjectChoice & {
            readonly repositoryIdentity?: { readonly canonicalKey: string } | null | undefined;
          }
        >;
        readonly nextCursor: number | null;
      } = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
        .pipe(Effect.mapError(fromRemote));
      for (const { id, title, workspaceRoot, repositoryIdentity } of page.projects) {
        if (repositoryIdentity?.canonicalKey === key) {
          matchesById.set(id, { id, title, workspaceRoot });
        }
      }
      cursor = page.nextCursor;
    }
    const matches = [...matchesById.values()];
    if (matches.length === 1) return { projectId: matches[0]!.id, reason: null } as const;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? `No project there has this repository (${key}). Add it there first.`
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
   * Sends one file to the linked environment through its signed upload route. A temporary
   * transport failure or gateway error is retried; anything else fails with what to do.
   */
  const uploadFile = Effect.fn("ThreadHandoff.uploadFile")(function* (input: {
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly environmentId: EnvironmentId;
    readonly resolved: PeerLinks.ResolvedPeerLink;
    readonly filePath: string;
    readonly type: "file" | "image";
    readonly name: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    /** A bundle has no fallback, so the encrypted link's per-request cap refuses the move. */
    readonly noiseLimit: "error" | "degrade";
  }): Effect.fn.Return<{ readonly attachmentId: string } | null, ThreadHandoffError> {
    if (uploadGoesOverNoise(input.resolved.url) && input.sizeBytes > NOISE_HTTP_MAX_REQUEST_BYTES) {
      if (input.noiseLimit === "degrade") return null;
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: NOISE_UPLOAD_LIMIT_MESSAGE,
      });
    }
    const normalizedMimeType = input.mimeType.toLowerCase();
    // The tool's schema narrows an image to the mime types providers accept.
    const uploadInput =
      input.type === "file"
        ? {
            type: "file" as const,
            name: input.name,
            mimeType: input.mimeType,
            sizeBytes: input.sizeBytes,
          }
        : isProviderSendTurnSupportedImageMimeType(normalizedMimeType)
          ? {
              type: "image" as const,
              name: input.name,
              mimeType:
                normalizedMimeType as (typeof PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES)[number],
              sizeBytes: input.sizeBytes,
            }
          : null;
    if (uploadInput === null) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: `An image of type '${input.mimeType}' cannot be moved.`,
      });
    }
    const prepared = yield* forwarding
      .call(
        input.scope,
        AttachmentToolkit.tools.t3_attachment_prepare_upload,
        input.environmentId,
        {
          upload: uploadInput,
        },
      )
      .pipe(Effect.mapError(fromRemote));
    const send = Effect.fn("ThreadHandoff.uploadFile.send")(function* () {
      const request = HttpClientRequest.post(`${input.resolved.url}${prepared.relativeUrl}`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${input.resolved.token}`),
        HttpClientRequest.setBody(
          HttpBody.stream(fileSystem.stream(input.filePath), input.mimeType, input.sizeBytes),
        ),
      );
      return yield* httpClient.execute(request);
    }, Effect.scoped);
    for (let attempt = 0; ; attempt++) {
      const result = yield* Effect.result(send());
      if (result._tag === "Success" && result.success.status === 204) {
        return { attachmentId: prepared.attachmentId };
      }
      const temporary =
        result._tag === "Failure" || RETRYABLE_UPLOAD_STATUSES.has(result.success.status);
      const delay = UPLOAD_RETRY_DELAYS_MS[attempt];
      if (temporary && delay !== undefined) {
        yield* Effect.sleep(Duration.millis(delay));
        continue;
      }
      if (result._tag === "Failure") {
        return yield* new ThreadHandoffError({
          reason: "failed",
          message: "The linked environment stopped answering mid-upload.",
        });
      }
      const response = result.success;
      const status = `HTTP ${response.status}`;
      if (RETRYABLE_UPLOAD_STATUSES.has(response.status)) {
        return yield* new ThreadHandoffError({
          reason: "failed",
          message: `The upload gateway returned a temporary error (${status}). Try again in a moment.`,
        });
      }
      let detail = "";
      if (/^text\/plain(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) {
        const prefix = new Uint8Array(1024);
        let length = 0;
        detail = yield* response.stream.pipe(
          Stream.runForEachWhile((chunk) =>
            Effect.sync(() => {
              const part = chunk.subarray(0, prefix.length - length);
              prefix.set(part, length);
              length += part.length;
              return length < prefix.length;
            }),
          ),
          Effect.timeout("2 seconds"),
          Effect.map(() => {
            const text = new TextDecoder().decode(prefix.subarray(0, length));
            // A word cut at the read limit can contain only the beginning of a credential.
            const completeWords = length === prefix.length ? text.replace(/\S+$/, "") : text;
            return completeWords
              .replaceAll(prepared.relativeUrl, "[redacted upload path]")
              .replaceAll(input.resolved.token, "[redacted token]")
              .trim()
              .slice(0, 300);
          }),
          Effect.orElseSucceed(() => ""),
        );
      }
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (${status})${detail ? `: ${detail}` : "."}`,
      });
    }
  });

  const truncateMessageText = (text: string) =>
    text.length > MAX_IMPORTED_MESSAGE_CHARS
      ? `${text.slice(0, MAX_IMPORTED_MESSAGE_CHARS)}${TRUNCATED_MESSAGE_SUFFIX}`
      : text;
  const totalMessageBytes = (messages: ReadonlyArray<OrchestratorMcpImportedMessage>) =>
    messages.reduce((sum, message) => sum + importedMessageBytes(message), 0);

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
    const work = new Map(extras.map((extra) => [extra.cwd, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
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

  /**
   * The conversation as the thread there will see it: messages from the latest `/clear`
   * boundary on, without rolled-back or never-started turns. Structured context becomes plain
   * text. Attachments are uploaded ahead of the import; one that cannot travel becomes a note in
   * the message instead of stopping the move. Over-long histories keep their newest messages.
   */
  const conversation = Effect.fn("ThreadHandoff.conversation")(function* (input: {
    readonly threadId: ThreadId;
    readonly scope: McpInvocationContext.McpThreadInvocationScope;
    readonly resolved: PeerLinks.ResolvedPeerLink;
    /** Subagent reports to carry past the history, as the newest assistant messages. */
    readonly reports?: ReadonlyArray<string> | undefined;
  }) {
    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs", "attempts", "messages", "turnItems"], {
        messageRoles: ["user", "assistant"],
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The conversation could not be read.",
              cause,
            }),
        ),
      );
    const historyRuns = records.runs.map((run) =>
      run.status === "rolled_back"
        ? {
            ...run,
            status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
          }
        : run,
    );
    const excludedRunIds = new Set(
      records.runs
        .filter((run) => run.status === "rolled_back" || cancelledBeforeStart(run))
        .map((run) => run.id),
    );
    const runOrdinals = new Map(records.runs.map((run) => [run.id, run.ordinal]));
    const boundary = contextBoundaryOrdinal({
      runs: historyRuns,
      turnItems: records.turnItems,
    });
    const itemIsVisible = createOrchestrationV2TurnItemVisibility({
      runs: historyRuns,
      attempts: records.attempts,
      items: records.turnItems,
    });
    const hiddenMessageIds = new Set(
      records.turnItems.flatMap((item) =>
        !itemIsVisible(item) && (item.type === "user_message" || item.type === "assistant_message")
          ? [item.messageId]
          : [],
      ),
    );
    const visibleMessages = records.messages.filter((message) => {
      if (message.runId !== null && excludedRunIds.has(message.runId)) return false;
      if (hiddenMessageIds.has(message.id)) return false;
      if (message.runId !== null && boundary > 0) {
        const ordinal = runOrdinals.get(message.runId);
        if (ordinal !== undefined && ordinal < boundary) return false;
      }
      return true;
    });

    const attachmentsSupported = input.resolved.capabilities.threadImportAttachments === true;
    let transferredBytes = 0;
    const transferAttachment: (
      attachment: ChatAttachment,
    ) => Effect.Effect<ImportedAttachment, ThreadHandoffError> = Effect.fn(
      "ThreadHandoff.conversation.transferAttachment",
    )(function* (attachment) {
      if (attachment.type !== "image" && attachment.type !== "file") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `An attachment of type '${attachment.type}' cannot be moved.`,
        });
      }
      const filePath = resolveAttachmentPathById({
        attachmentsDir: serverConfig.attachmentsDir,
        attachmentId: attachment.id,
      });
      if (filePath === null) {
        return yield* new ThreadHandoffError({
          reason: "failed",
          message: `Attachment '${attachment.name}' is no longer on this machine.`,
        });
      }
      const info = yield* fileSystem.stat(filePath).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: `Attachment '${attachment.name}' could not be read.`,
              cause,
            }),
        ),
      );
      const sizeBytes = Number(info.size);
      const limit =
        attachment.type === "image"
          ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
          : PROVIDER_SEND_TURN_MAX_FILE_BYTES;
      if (
        sizeBytes <= 0 ||
        sizeBytes > limit ||
        transferredBytes + sizeBytes > MAX_MOVE_ATTACHMENT_BYTES
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `Attachment '${attachment.name}' is too large to move.`,
        });
      }
      const uploaded = yield* uploadFile({
        scope: input.scope,
        environmentId: input.resolved.link.environmentId,
        resolved: input.resolved,
        filePath,
        type: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes,
        noiseLimit: "degrade",
      });
      if (uploaded === null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `Attachment '${attachment.name}' is too large for the encrypted link.`,
        });
      }
      transferredBytes += sizeBytes;
      return {
        attachmentId: uploaded.attachmentId,
        type: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes,
      };
    });
    const prepareAttachments = Effect.fn("ThreadHandoff.conversation.prepareAttachments")(
      function* (attachmentList: ReadonlyArray<ChatAttachment>) {
        const uploaded: Array<ImportedAttachment> = [];
        const omitted: string[] = [];
        for (const attachment of attachmentList) {
          if (!attachmentsSupported || uploaded.length >= MAX_IMPORTED_MESSAGE_ATTACHMENTS) {
            omitted.push(`[Attachment omitted: ${attachment.name}]`);
            continue;
          }
          const result = yield* Effect.result(transferAttachment(attachment));
          if (result._tag === "Success") uploaded.push(result.success);
          else omitted.push(`[Attachment omitted: ${attachment.name}]`);
        }
        return { uploaded, omitted };
      },
    );

    // Reports are the newest messages, so they lead the newest-first list and land last.
    const reports = input.reports ?? [];
    const reportsNow = reports.length === 0 ? undefined : yield* DateTime.now;
    const newestFirst: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
      role: "assistant",
      text,
      createdAt: DateTime.formatIso(reportsNow!),
    }));
    let bytes = totalMessageBytes(newestFirst);
    let omittedEarlier = false;
    for (const message of visibleMessages.toReversed()) {
      if (
        message.streaming ||
        message.notification !== undefined ||
        message.delegatedCompletion !== undefined
      )
        continue;
      // Past the limit, earlier messages are dropped without uploading their attachments.
      if (newestFirst.length >= MAX_IMPORTED_MESSAGES) {
        omittedEarlier = true;
        break;
      }
      const prepared = yield* prepareAttachments(message.attachments);
      const contextRecords = message.context?.records ?? [];
      const text = [
        contextRecords.length > 0
          ? describeDraftContext(message.text, contextRecords)
          : message.text,
        ...prepared.omitted,
      ]
        .filter((part) => part.trim() !== "")
        .join("\n\n");
      if (text.trim() === "" && prepared.uploaded.length === 0) continue;
      const imported: OrchestratorMcpImportedMessage = {
        role: message.role === "user" ? "user" : "assistant",
        text: truncateMessageText(text),
        createdAt: DateTime.formatIso(message.createdAt),
        ...(prepared.uploaded.length === 0 ? {} : { attachments: prepared.uploaded }),
      };
      const size = importedMessageBytes(imported);
      if (bytes + size > MAX_IMPORTED_BYTES) {
        omittedEarlier = true;
        break;
      }
      newestFirst.push(imported);
      bytes += size;
    }
    const messages = newestFirst.toReversed();
    if (!omittedEarlier || messages.length === 0) return messages;
    const withPrefix = (
      message: OrchestratorMcpImportedMessage,
    ): OrchestratorMcpImportedMessage => ({
      ...message,
      text: truncateMessageText(`${OMITTED_HISTORY_PREFIX}${message.text}`),
    });
    messages[0] = withPrefix(messages[0]!);
    while (totalMessageBytes(messages) > MAX_IMPORTED_BYTES && messages.length > 1) {
      messages.shift();
      messages[0] = withPrefix(messages[0]!);
    }
    return messages;
  });

  /** Each unconfirmed import, so a restart or a later settle can retry it a bounded number of times. */
  const recovering = new Map<ThreadId, { readonly handoffId: string; readonly attempts: number }>();
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    const threadId = thread.id;
    const stopRecovering = () => {
      if (recovering.get(threadId)?.handoffId === handoff.handoffId) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    // The exact prompt the import carried, LFS guidance included, so a target that accepted the
    // thread but started no first turn still hands the user the full recovery instructions.
    let sentContinuationPrompt: string | undefined;
    if (uncertain) {
      const attempts = (recovering.get(threadId)?.attempts ?? 0) + 1;
      if (attempts > MAX_CONFIRM_IMPORT_ATTEMPTS) {
        const message =
          "The move could not be confirmed after several tries. Check whether this thread arrived on the other machine before moving it again.";
        yield* setHandoff(
          threadId,
          "departing",
          {
            state: "failed",
            handoffId: handoff.handoffId,
            environmentId: handoff.environmentId,
            label: handoff.label,
            lastError: message,
          },
          "failed",
        );
        stopRecovering();
        return yield* new ThreadHandoffError({ reason: "failed", message });
      }
      recovering.set(threadId, { handoffId: handoff.handoffId, attempts });
    }
    const scope = scopeFor(thread);
    const result = yield* Effect.gen(function* () {
      const project = yield* requireSingleWorkspace(thread);
      const projectId = yield* remoteProject(
        scope,
        handoff.environmentId,
        thread.projectId,
        handoff.projectId,
      );
      const cwd =
        thread.workspace?.bindings.find(
          (binding) => binding.rootId === thread.workspace?.primaryRootId,
        )?.executionPath ??
        thread.worktreePath ??
        project.workspaceRoot;
      const resolved = yield* links
        .resolve(handoff.environmentId)
        .pipe(
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
          ),
        );
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        handoff.confirmingImport === true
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
      // The subagents' own checkouts travel too: their work is not in this thread's branch.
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
        ...[...checkouts].map(([path, branch]) => ({ cwd: path, branch })),
      ];
      // A retry still confirms the import it sent when the checkout is gone since.
      const orSentBundle = <E>(error: E) =>
        handoff.sentBundle === undefined ? Effect.fail(error) : Effect.undefined;
      // Pack before uploading anything: a checkout that cannot move must not leave
      // history attachments behind on the other machine.
      const packed = yield* git
        .pack({
          cwd,
          handoffId: handoff.handoffId,
          outDir: tempDir,
          trackedFolders,
          extras: requested,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ThreadHandoffError({
                reason: "refused",
                message:
                  error._tag === "HandoffNotARepositoryError"
                    ? "Moving a folder that is not a Git repository is not supported. Its files would stay behind."
                    : error.message,
              }),
          ),
          Effect.catch(orSentBundle),
        );
      if (
        packed !== undefined &&
        packed.projectSubpath !== "" &&
        resolved.capabilities.threadImportProjectSubpath !== true
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Update the destination to move a project in a repository subdirectory.",
        });
      }
      // The encrypted link caps one request; a bundle over it would fail after the history
      // uploads had already gone, so refuse before uploading them.
      if (
        packed !== undefined &&
        uploadGoesOverNoise(resolved.url) &&
        packed.bundleBytes > NOISE_HTTP_MAX_REQUEST_BYTES
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: NOISE_UPLOAD_LIMIT_MESSAGE,
        });
      }
      // The bundle's own metadata travels with it, so a retry that reuses the sent bundle keeps
      // the exact subagent branches and LFS guidance it carried, even if the source is gone.
      const packedExtras = packed?.extras ?? [];
      const packedSubagentBranches = packedExtras.flatMap(({ branch, commit }) =>
        commit === null ? [] : [{ branch, commit }],
      );
      const packedLfs = packed?.lfs === true;
      const packedSubagentLfs = packedExtras.some(
        (extra) => extra.commit !== null && extra.lfs === true,
      );
      const uploaded =
        packed === undefined
          ? undefined
          : yield* uploadFile({
              scope,
              environmentId: handoff.environmentId,
              resolved,
              filePath: packed.bundlePath,
              type: "file",
              name: `${packed.snapshot.slice(0, 12)}.bundle`,
              mimeType: "application/x-git-bundle",
              sizeBytes: packed.bundleBytes,
              noiseLimit: "error",
            }).pipe(
              Effect.map((uploadedBundle) =>
                uploadedBundle === null
                  ? null
                  : {
                      attachmentId: uploadedBundle.attachmentId,
                      branch: packed.branch,
                      tip: packed.tip,
                      snapshot: packed.snapshot,
                      ...(packed.projectSubpath === ""
                        ? {}
                        : { projectSubpath: packed.projectSubpath }),
                      // Always written, so an absent key means an older record made before it
                      // existed rather than a move that carried no subagent branches or LFS.
                      subagentBranches: packedSubagentBranches,
                      lfs: packedLfs,
                      subagentLfs: packedSubagentLfs,
                    },
              ),
              Effect.catch(orSentBundle),
            );
      if (uploaded === null) {
        return yield* new ThreadHandoffError({
          reason: "failed",
          message: NOISE_UPLOAD_LIMIT_MESSAGE,
        });
      }
      const bundle = uploaded ?? handoff.sentBundle;
      // A retry that could not upload its own bundle reuses whatever the sent one recorded.
      // `sentBundle` and `subagentBranches` are introduced together here, so new records always
      // write these keys; an external older record missing them simply carried no subagent work.
      // Never mix this pack's commits into an old bundle that never reached the other machine.
      const sentBundle = handoff.sentBundle;
      const reusingSentBundle = uploaded == null && sentBundle !== undefined;
      const subagentBranches = reusingSentBundle
        ? (sentBundle.subagentBranches ?? [])
        : packedSubagentBranches;
      const lfs = reusingSentBundle ? (sentBundle.lfs ?? false) : packedLfs;
      const subagentLfs = reusingSentBundle ? (sentBundle.subagentLfs ?? false) : packedSubagentLfs;
      // The report must name the branches this import actually carries. A reusing retry may send
      // an older bundle whose branches differ from this pack's, and this pack never reached the
      // other machine.
      const reportExtras = reusingSentBundle
        ? subagentBranches.map(({ branch, commit }) => {
            const packedExtra = packedExtras.find((extra) => extra.branch === branch);
            // Only this pack's report describes where this exact commit went. A different
            // commit may have been `left` behind or `pushedCommit` elsewhere, so spreading it
            // would contradict the branch the old bundle actually restores.
            return packedExtra?.commit === commit
              ? { ...packedExtra, commit }
              : {
                  branch,
                  commit,
                  uncommitted: false,
                  ...(packedExtra?.cwd === undefined ? {} : { cwd: packedExtra.cwd }),
                };
          })
        : packedExtras;
      const continuation =
        handoff.continuationPrompt ??
        (bundle === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      const lfsNotice = lfs
        ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
        : subagentLfs
          ? ` Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : "";
      const importedContinuationPrompt =
        continuation.slice(0, 120_000 - lfsNotice.length) + lfsNotice;
      sentContinuationPrompt = importedContinuationPrompt;
      const importBase = {
        source: {
          environmentId: hereId,
          threadId,
          handoffId: handoff.handoffId,
        },
        projectId,
        title: thread.title,
        modelSelection: thread.modelSelection,
        runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
        interactionMode: thread.interactionMode,
        continuationPrompt: importedContinuationPrompt,
      };
      const importArgs = {
        ...importBase,
        ...(bundle === undefined ? {} : { bundle }),
        messages: yield* conversation({
          threadId,
          scope,
          resolved,
          reports: subagentReports(subagents, reportExtras),
        }),
        ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
      };
      const importWith = (args: typeof importArgs & { readonly group?: ThreadGroup }) =>
        forwarding.call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, args);
      const group = thread.group;
      const importThere = group
        ? importWith({ ...importArgs, group }).pipe(
            Effect.catchIf(
              (error) =>
                refusesArgument(error, "group") && !refusesArgument(error, "subagentBranches"),
              () => importWith(importArgs),
            ),
          )
        : importWith(importArgs);
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          "departing",
          {
            ...handoff,
            confirmingImport: true,
            ...(bundle === undefined ? {} : { sentBundle: bundle }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() =>
            Effect.sync(() =>
              recovering.set(threadId, { handoffId: handoff.handoffId, attempts: 1 }),
            ),
          ),
          Effect.uninterruptible,
        );
      }
      const reply = yield* Effect.result(importThere);
      if (reply._tag === "Success") return reply.success;
      if (reply.failure.code !== "orchestration_error") {
        // A retried import returns the thread an earlier one created, so a refusal means none landed.
        uncertain = false;
        return yield* fromRemote(reply.failure);
      }
      // The reply may have been lost after the import landed. Ask again; an `invalid_request`
      // proves the thread was never created there, so the move is definitely failed.
      const retry = yield* Effect.result(importThere);
      if (retry._tag === "Success") return retry.success;
      if (retry.failure.code === "invalid_request") {
        uncertain = false;
        return yield* fromRemote(retry.failure);
      }
      uncertain = true;
      return yield* fromRemote(retry.failure);
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* failMove(threadId, "departing", {
        state: "failed",
        handoffId: handoff.handoffId,
        environmentId: handoff.environmentId,
        label: handoff.label,
        lastError: result.failure.message,
      });
      stopRecovering();
      return yield* result.failure;
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
      ...(result.success.runId === null
        ? {
            continuationPrompt:
              sentContinuationPrompt ?? handoff.continuationPrompt ?? DEFAULT_CONTINUATION,
          }
        : {}),
    };
    yield* setHandoff(threadId, "departing", departed, "departed");
    stopRecovering();
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const departureFibers = new Map<
    ThreadId,
    Fiber.Fiber<OrchestrationV2ThreadHandoff | undefined, ThreadHandoffError>
  >();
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
    // Registered here, so a cancel still reaches the move if its caller went away mid-move.
    const fiber = Fiber.getCurrent();
    if (fiber !== undefined) departureFibers.set(threadId, fiber);
    return yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          departing.delete(handoffId);
          if (fiber !== undefined && departureFibers.get(threadId) === fiber)
            departureFibers.delete(threadId);
        }),
      ),
    );
  });

  /** Runs a move in its own fiber, so a cancel can stop it while the caller still waits. */
  const departTracked = Effect.fn("ThreadHandoff.departTracked")(function* (threadId: ThreadId) {
    return yield* depart(threadId).pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join));
  });

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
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
      // A project inside a repository subdirectory needs a destination that can place it there.
      const projectSubpath = yield* localProjectSubpath(records.thread);
      return yield* Effect.forEach(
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
                      ? link.urls.length === 0
                        ? PeerLinks.NOISE_LINK_POLICY_BLOCKED
                        : "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            if (projectSubpath !== "") {
              const resolved = yield* links
                .resolve(link.environmentId)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (
                resolved !== undefined &&
                resolved.capabilities.threadImportProjectSubpath !== true
              ) {
                return {
                  ...destination,
                  projectId: null,
                  reason: "Update the destination to move a project in a repository subdirectory.",
                };
              }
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
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const preflight: ThreadHandoff["Service"]["preflight"] = Effect.fn("ThreadHandoff.preflight")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (thread.archivedAt !== null) {
        return { blockedReason: "Unarchive the thread to move it." };
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return { blockedReason: STILL_FENCED };
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return { blockedReason: `This thread's move is already ${current}.` };
      }
      const project = yield* Effect.result(requireSingleWorkspace(thread));
      if (project._tag === "Failure") return { blockedReason: project.failure.message };
      if (yield* subagentsStillWork(threadId)) return { blockedReason: SUBAGENTS_STILL_WORK };
      const cwd = checkoutPath(thread, project.success.workspaceRoot);
      const notARepository = {
        blockedReason:
          "Moving a folder that is not a Git repository is not supported. Its files would stay behind.",
      };
      if (cwd === undefined) return notARepository;
      const checkout = yield* git.inspectCheckout(cwd);
      if (!checkout.isRepository) return notARepository;
      return {};
    },
  );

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
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { messageRoles: [] })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      yield* requireSingleWorkspace(thread);
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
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

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      yield* requireSingleWorkspace(thread);
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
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
      // The stored link, without probing every other machine just to find its label.
      const link = Option.getOrUndefined(
        yield* links.get(input.environmentId).pipe(Effect.orElseSucceed(() => Option.none())),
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
      // Resolved once and kept, so a restart mid-move lands in the same project.
      const projectId = yield* remoteProject(
        scopeFor(thread),
        input.environmentId,
        thread.projectId,
        projectHint,
      );
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const busy = records.runs.some(
        (run) =>
          run.status === "running" ||
          run.status === "starting" ||
          run.status === "waiting" ||
          run.status === "queued" ||
          run.status === "preparing",
      );
      const base = {
        handoffId,
        environmentId: input.environmentId,
        label: link.label,
        projectId,
        ...(request?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: request.continuationPrompt }),
      };
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        if (busy) {
          // The agent that asked is still in its turn; anything else the user stops first.
          if (request === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "The thread is running a turn. Stop it, then move it.",
            });
          }
          const pending: OrchestrationV2ThreadHandoff = {
            state: "pending",
            ...base,
            acceptedAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* setHandoff(input.threadId, current, pending, "pending", undefined, request.id);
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
        if (yield* subagentsStillWork(input.threadId)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: SUBAGENTS_STILL_WORK,
          });
        }
        const moving: OrchestrationV2ThreadHandoff = { state: "departing", ...base };
        yield* setHandoff(input.threadId, current, moving, "departing", undefined, request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        return (yield* departTracked(input.threadId)) ?? moving;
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
        handoff === undefined ||
        (handoff.state !== "pending" &&
          handoff.state !== "departing" &&
          handoff.state !== "failed") ||
        (input.handoffId !== undefined && handoff.handoffId !== input.handoffId)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      if (handoff.state === "departing") {
        // Stop the move already under way; whatever it packed or sent is spent or disposable.
        const fiber = departureFibers.get(input.threadId);
        if (fiber !== undefined) {
          yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          departureFibers.delete(input.threadId);
        }
        recovering.delete(input.threadId);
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
  const settle = Effect.fn("ThreadHandoff.settle", { attributes: routineSpan })(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (shell.thread.handoff === undefined) return;
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        const live = records.runs.some(
          (run) =>
            run.status === "running" ||
            run.status === "starting" ||
            run.status === "waiting" ||
            run.status === "preparing",
        );
        if (live) return;
        // Someone wrote after the user accepted, steered into the turn or queued
        // after it: new instructions win. That is the user, or an agent the
        // user works through, such as an orchestrator.
        const asked =
          (handoff.acceptedAt === undefined
            ? undefined
            : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
          records.runs.at(-1)?.requestedAt;
        const writtenSince = records.messages.some(
          (message) => asked !== undefined && DateTime.isGreaterThan(message.createdAt, asked),
        );
        if (writtenSince || records.runs.some((run) => run.status === "queued")) {
          yield* setHandoff(threadId, "pending", null, "cancel-by-user", handoff.handoffId);
          return;
        }
        if (yield* subagentsStillWork(threadId)) {
          const { acceptedAt: _a, projectId: _p, continuationPrompt: _c, ...failed } = handoff;
          yield* failMove(threadId, "pending", {
            ...failed,
            state: "failed",
            lastError: SUBAGENTS_STILL_WORK,
          });
          return;
        }
        const { acceptedAt: _accepted, ...moving } = handoff;
        yield* setHandoff(threadId, "pending", { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* departTracked(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getShellSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.match(snapshot, {
            onNone: () => [],
            onSome: (shells) =>
              shells.threads.filter(
                (shell) =>
                  shell.handoff?.state === "pending" || shell.handoff?.state === "departing",
              ),
          }),
          (shell) => settle(shell.id).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        // Turns that ended from the snapshot on, during that sweep included, still settle.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamDomainEvents,
          onSome: ({ snapshotSequence }) => threads.streamDomainEventsFrom(snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                event.payload.status,
              ),
          ),
          Stream.map((event) => event.threadId),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...recovering.keys()])),
            ),
          ),
          // Each thread settles on its own fiber: one stalled move must not hold up the others.
          Stream.runForEach((threadId) => settle(threadId).pipe(Effect.forkIn(handoffs))),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({ options, preflight, propose, start, cancel, adopt, start_, settle });
});

export const layer = Layer.effect(ThreadHandoff, make);
