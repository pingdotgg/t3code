import { remapComposerContextAttachments } from "@t3tools/shared/composerContextReferences";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  type AttachmentCreateUploadUrlInput,
  type ChatAttachment,
  ChatFileAttachment,
  ChatImageAttachment,
  CommandId,
  type EnvironmentId,
  isMovedThreadId,
  isOrchestrationV2WorkActive,
  linkOriginIsFenced,
  type MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHandoff,
  type OrchestrationV2ThreadHandoffMessage,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpThreadImportMessage,
  type ProjectId,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type RuntimeMode,
  type ThreadHandoffOption,
  type ThreadHandoffProjectChoice,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import { withoutGuestAttribution } from "../../orchestration-v2/GuestShareDecider.ts";
import { isProviderSignOutPrompt } from "../../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffGit from "./HandoffGit.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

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
     * request, and the thread moves once the asking turn ends. With `message` it moves after
     * everything queued and runs that message there as the user's own. Returns the move's state.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      readonly message?: OrchestrationV2ThreadHandoffMessage | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, or cancels a move still waiting for its turn to end.
     * For a move that failed, `messageId` says the caller took its message back: the thread
     * stops holding it and its files.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      /** Only while this is still the move waiting; a newer one is left alone. */
      readonly handoffId?: string | undefined;
      readonly messageId?: MessageId | undefined;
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
  "Background subagents are still working in this thread. Move it once they finish, or stop them.";

/** An upload as `t3_attachment_prepare_upload` takes it, before its size is known. */
type UploadWithoutSize = AttachmentCreateUploadUrlInput extends infer Upload
  ? Upload extends unknown
    ? Omit<Upload, "sizeBytes">
    : never
  : never;

type ImportedAttachment = OrchestratorMcpThreadImportMessage["attachments"][number];
const isFileAttachment = Schema.is(ChatFileAttachment);
const isImageAttachment = Schema.is(ChatImageAttachment);

/**
 * How a sent attachment is uploaded there, and what the import then names it. A screenshot's
 * provenance stays here, as the import's schema leaves it out.
 */
const carriedAttachment = (
  attachment: ChatAttachment,
):
  | { readonly upload: UploadWithoutSize; readonly withId: (id: string) => ImportedAttachment }
  | undefined => {
  if (isFileAttachment(attachment)) {
    const { type, name, mimeType } = attachment;
    return { upload: { type, name, mimeType }, withId: (id) => ({ ...attachment, id }) };
  }
  if (!isImageAttachment(attachment)) return undefined;
  const { name, sizeBytes } = attachment;
  const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
    (supported) => supported === attachment.mimeType.toLowerCase(),
  );
  if (mimeType === undefined) return undefined;
  return {
    upload: { type: "image", name, mimeType },
    withId: (id) => ({ type: "image", id, name, mimeType, sizeBytes }),
  };
};

const updateThere = (label: string) => `Update mTalk on ${label} to move a thread with a message.`;

const fromRemote = (cause: OrchestratorMcpFailure) =>
  new ThreadHandoffError({ reason: "failed", message: cause.message, cause });

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const claimServices = Effect.provide(
    yield* Effect.context<
      ServerConfig.ServerConfig | FileSystem.FileSystem | DocumentText.DocumentText
    >(),
  );
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** A machine too old to run a moved message would drop it, so the move is refused. */
  const requireMoveWithMessage = (environmentId: EnvironmentId, label: string) =>
    links.resolve(environmentId).pipe(
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
      ),
      Effect.flatMap((there) =>
        there.capabilities.threadMoveWithMessage === true
          ? Effect.void
          : Effect.fail(new ThreadHandoffError({ reason: "refused", message: updateThere(label) })),
      ),
    );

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

  /**
   * Changes the thread's move only while it is still `from`, the move the caller read, so a
   * late step of one move never ends or replaces a newer one.
   */
  const setHandoff = (
    threadId: ThreadId,
    from: Pick<OrchestrationV2ThreadHandoff, "state" | "handoffId"> | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    acceptRequestId?: TurnItemId,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? from?.handoffId ?? "clear"}:${step}`,
        ),
        threadId,
        expected: from?.state ?? null,
        ...(from === null ? {} : { expectedHandoffId: from.handoffId }),
        handoff,
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) =>
            new ThreadHandoffError({
              reason: "refused",
              message: userFacingDispatchErrorMessage(error) ?? error.message,
            }),
        ),
      );

  /** A move that ended without leaving; a message it carried goes back to the user. */
  const failedWith = (
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "pending" | "departing" }>,
    lastError: string,
  ): OrchestrationV2ThreadHandoff => ({
    state: "failed",
    handoffId: handoff.handoffId,
    environmentId: handoff.environmentId,
    label: handoff.label,
    lastError,
    ...(handoff.message === undefined ? {} : { message: handoff.message }),
    ...(handoff.message === undefined || handoff.projectId === undefined
      ? {}
      : { projectId: handoff.projectId }),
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

  /** The conversation as the thread there will see it. */
  const conversation = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: 2_000,
      })
      .pipe(
        Effect.map((records) => {
          const messages: Array<OrchestratorMcpImportedMessage> = [];
          let bytes = 0;
          for (const message of records.messages.toReversed()) {
            if (
              message.streaming ||
              message.notification !== undefined ||
              message.delegatedCompletion !== undefined ||
              message.text.trim() === ""
            )
              continue;
            const imported = {
              role: message.role === "user" ? ("user" as const) : ("assistant" as const),
              text: message.text.slice(0, 200_000),
              createdAt: DateTime.formatIso(message.createdAt),
            };
            bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
            if (bytes > 4 * 1024 * 1024) break;
            messages.push(imported);
          }
          return messages.reverse();
        }),
        Effect.mapError(
          () =>
            new ThreadHandoffError({
              reason: "failed",
              message: "The conversation could not be read.",
            }),
        ),
      );

  /** Uploads a file there through its signed upload route; returns its pending upload id. */
  const upload = Effect.fn("ThreadHandoff.upload")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    file: {
      readonly path: string;
      /** The upload as the tool takes it; its size is the file's. */
      readonly upload: UploadWithoutSize;
      readonly unreadable: string;
    },
  ) {
    const bytes = yield* fileSystem
      .readFile(file.path)
      .pipe(
        Effect.mapError(
          () => new ThreadHandoffError({ reason: "failed", message: file.unreadable }),
        ),
      );
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, {
        upload: { ...file.upload, sizeBytes: bytes.byteLength },
      })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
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

  /** The message as the import carries it, its attachments uploaded there first. */
  const carryMessage = Effect.fn("ThreadHandoff.carryMessage")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    message: OrchestrationV2ThreadHandoffMessage,
  ) {
    const attachments = yield* Effect.forEach(message.attachments, (attachment) =>
      Effect.gen(function* () {
        const path = resolveAttachmentPath({
          attachmentsDir: serverConfig.attachmentsDir,
          attachment,
        });
        const unreadable = `The attachment ${attachment.name} could not be read. Attach it again.`;
        const carried = carriedAttachment(attachment);
        if (path === null || carried === undefined) {
          return yield* new ThreadHandoffError({ reason: "failed", message: unreadable });
        }
        const id = yield* upload(scope, environmentId, {
          path,
          upload: carried.upload,
          unreadable,
        });
        return carried.withId(id);
      }),
    );
    const context = remapComposerContextAttachments(
      message.context,
      message.attachments,
      attachments,
    );
    return {
      text: message.text,
      attachments,
      ...(context === undefined ? {} : { context }),
    } satisfies OrchestratorMcpThreadImportMessage;
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const recovering = new Map<ThreadId, string>();
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    const threadId = thread.id;
    const stopRecovering = () => {
      if (recovering.get(threadId) === handoff.handoffId) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    if (uncertain) recovering.set(threadId, handoff.handoffId);
    const scope = scopeFor(thread);
    const result = yield* Effect.gen(function* () {
      const projectId = yield* remoteProject(
        scope,
        handoff.environmentId,
        thread.projectId,
        handoff.projectId,
      );
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          () =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
            }),
        ),
      );
      const packed =
        cwd === undefined
          ? undefined
          : yield* git.pack({ cwd, handoffId: handoff.handoffId, outDir: tempDir }).pipe(
              Effect.catchTags({
                // A thread outside git moves with its conversation only.
                HandoffNotARepositoryError: () => Effect.undefined,
              }),
              Effect.mapError(
                (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
              ),
            );
      if (handoff.message !== undefined) {
        yield* requireMoveWithMessage(handoff.environmentId, handoff.label);
      }
      const attachmentId =
        packed === undefined
          ? undefined
          : yield* upload(scope, handoff.environmentId, {
              path: packed.bundlePath,
              upload: {
                type: "file",
                name: `${packed.snapshot.slice(0, 12)}.bundle`,
                mimeType: "application/x-git-bundle",
              },
              unreadable: "The bundle could not be read.",
            });
      const carried =
        handoff.message === undefined
          ? undefined
          : yield* carryMessage(scope, handoff.environmentId, handoff.message);
      const importThere = forwarding.call(
        scope,
        ProjectToolkit.tools.t3_thread_import,
        handoff.environmentId,
        {
          source: {
            environmentId: hereId,
            threadId,
            handoffId: handoff.handoffId,
          },
          projectId,
          title: thread.title,
          modelSelection: handoff.message?.modelSelection ?? thread.modelSelection,
          runtimeMode: yield* modeWithinLink(handoff.environmentId, thread.runtimeMode),
          interactionMode: thread.interactionMode,
          messages: yield* conversation(threadId),
          // The user's own message starts the thread there in place of the canned prompt.
          ...(carried === undefined
            ? {
                continuationPrompt:
                  handoff.continuationPrompt ??
                  (packed === undefined
                    ? "This thread was moved here with its conversation. Continue where it left off."
                    : DEFAULT_CONTINUATION),
              }
            : { message: carried }),
          ...(packed === undefined || attachmentId === undefined
            ? {}
            : {
                bundle: {
                  attachmentId,
                  branch: packed.branch,
                  tip: packed.tip,
                  snapshot: packed.snapshot,
                },
              }),
        },
      );
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* setHandoff(
          threadId,
          handoff,
          { ...handoff, confirmingImport: true },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, handoff.handoffId))),
          Effect.uninterruptible,
        );
      }
      const reply = yield* Effect.result(importThere);
      if (reply._tag === "Success") return reply.success;
      if (reply.failure.code !== "orchestration_error") return yield* fromRemote(reply.failure);
      uncertain = true;
      return yield* importThere.pipe(Effect.mapError(() => fromRemote(reply.failure)));
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Failure") {
      if (uncertain) return yield* result.failure;
      yield* setHandoff(threadId, handoff, failedWith(handoff, result.failure.message), "failed");
      stopRecovering();
      return yield* result.failure;
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* setHandoff(threadId, handoff, departed, "departed");
    stopRecovering();
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(
        Effect.mapError(
          () =>
            new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." }),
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

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
      Effect.orElseSucceed(() => false),
    );

  /** Work the thread shows as Waiting on: the agent resumes when it ends, as after a turn. */
  const backgroundWorkHolds = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map((shell) => backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? [])),
      Effect.orElseSucceed(() => false),
    );

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId) {
      const records = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(
          Effect.mapError(
            () =>
              new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." }),
          ),
        );
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
        ),
      );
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
                      ? "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            // Whether it can run a message a move carries, as it answers now; when it cannot be
            // asked, the row says why rather than that it is too old. The project check resolves
            // the link again inside each call; sharing one resolve would need the forwarding
            // layer to take a resolved link.
            const withMessage = links
              .resolve(link.environmentId)
              .pipe(
                Effect.map((resolved) =>
                  resolved.capabilities.threadMoveWithMessage === true
                    ? { moveWithMessage: true }
                    : {},
                ),
              );
            return yield* Effect.all(
              [
                inspectRemoteProject(
                  scopeFor(records.thread),
                  link.environmentId,
                  records.thread.projectId,
                ),
                withMessage,
              ],
              { concurrency: 2 },
            ).pipe(
              Effect.map(([match, message]) => ({ ...destination, ...match, ...message })),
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

  const keepMessage = (threadId: ThreadId, sent: OrchestrationV2ThreadHandoffMessage) => {
    // Only the server marks a message as a guest's, when a guest sends it.
    const message = withoutGuestAttribution(sent);
    return AttachmentClaims.claimPendingAttachments({
      threadId,
      attachments: message.attachments,
    }).pipe(
      claimServices,
      Effect.map(({ attachments, claimedPaths }) => {
        const context = remapComposerContextAttachments(
          message.context,
          message.attachments,
          attachments,
        );
        return {
          kept: {
            ...message,
            attachments,
            ...(context === undefined ? {} : { context }),
          } satisfies OrchestrationV2ThreadHandoffMessage,
          claimedPaths,
        };
      }),
      Effect.mapError(
        (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
      ),
    );
  };

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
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
        return yield* new ThreadHandoffError({ reason: "refused", message: STILL_FENCED });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // Replacing that move would delete the message no client has taken back yet.
      if (
        thread.handoff?.state === "failed" &&
        thread.handoff.message !== undefined &&
        input.message === undefined
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message:
            "This thread has a message that was not sent. Open it on desktop or web to get it back, then move it.",
        });
      }
      if (input.message !== undefined) {
        if (input.turnItemId !== undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "A move that answers an agent's request carries no message.",
          });
        }
        // Moving would part them from the thread they belong to.
        if (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Subagent threads and side chats stay with their parent thread.",
          });
        }
        if (input.message.text.trim() === "" && input.message.attachments.length === 0) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Write a message to move the thread with.",
          });
        }
        // Signing a provider out takes a scope a move does not check; it is no message to carry.
        if (isProviderSignOutPrompt(input.message)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "Send /logout on the machine whose provider it signs out.",
          });
        }
        // A file already stored is some thread's; the move deletes what it carried when it ends.
        if (
          input.message.attachments.some(
            (attachment) => !AttachmentClaims.attachmentIsPendingUpload(attachment),
          )
        ) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "A moved message accepts only pending attachment uploads.",
          });
        }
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
      if (input.message !== undefined) {
        yield* requireMoveWithMessage(input.environmentId, link.label);
      }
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
      // Until the move is recorded, nothing else knows these copies; a refusal deletes them.
      let claimed: Effect.Success<ReturnType<typeof keepMessage>> | undefined;
      let recorded = false;
      const record = (...args: Parameters<typeof setHandoff>) =>
        setHandoff(...args).pipe(Effect.tap(() => Effect.sync(() => (recorded = true))));
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        // Its attachments belong to the thread from now on, so they outlast the upload sweep.
        claimed =
          input.message === undefined
            ? undefined
            : yield* keepMessage(input.threadId, input.message);
        const message = claimed?.kept;
        const base = {
          handoffId,
          environmentId: input.environmentId,
          label: link.label,
          projectId,
          ...(request?.continuationPrompt === undefined
            ? {}
            : { continuationPrompt: request.continuationPrompt }),
          ...(message === undefined ? {} : { message }),
        };
        if (message !== undefined && (busy || (yield* backgroundWorkHolds(input.threadId)))) {
          const pending: OrchestrationV2ThreadHandoff = { state: "pending", ...base };
          yield* record(input.threadId, thread.handoff ?? null, pending, "pending");
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          return settled.thread.handoff ?? pending;
        }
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
          yield* record(input.threadId, thread.handoff ?? null, pending, "pending", request.id);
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
        yield* record(input.threadId, thread.handoff ?? null, moving, "departing", request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        return (yield* depart(input.threadId)) ?? moving;
      }).pipe(
        Effect.onError(() =>
          recorded || claimed === undefined
            ? Effect.void
            : AttachmentClaims.releaseClaimedAttachments(claimed.claimedPaths).pipe(claimServices),
        ),
        Effect.forkIn(handoffs),
        Effect.flatMap(Fiber.join),
      );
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
      if (input.messageId !== undefined) {
        // Taking a failed move's message back never ends the move that replaced it.
        if (handoff?.state !== "failed" || handoff.handoffId !== input.handoffId) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This thread's move changed.",
          });
        }
        // Taken back already, by this caller or another.
        if (handoff.message === undefined) return;
        if (handoff.message.messageId !== input.messageId) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "That message is not the one this move carried.",
          });
        }
        const { message: _message, projectId: _projectId, ...kept } = handoff;
        return yield* setHandoff(
          input.threadId,
          handoff,
          { ...kept, messageReturned: true },
          "message-returned",
        );
      }
      if (handoff?.state !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      // A device acting on the move it shows must not end a newer one.
      yield* setHandoff(
        input.threadId,
        { state: handoff.state, handoffId: input.handoffId ?? handoff.handoffId },
        null,
        "cancel",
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
        if (handoff.message !== undefined) {
          // A move with a message goes last: after what is queued and the work the thread
          // waits on, and not while Stop holds it.
          if (handoff.held === true || records.runs.some((run) => run.status === "queued")) return;
          if (yield* backgroundWorkHolds(threadId)) return;
        } else {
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
            yield* setHandoff(threadId, handoff, null, "cancel-by-user");
            return;
          }
        }
        if (yield* subagentsStillWork(threadId)) {
          yield* setHandoff(threadId, handoff, failedWith(handoff, SUBAGENTS_STILL_WORK), "failed");
          return;
        }
        const { acceptedAt: _accepted, held: _held, ...moving } = handoff;
        yield* setHandoff(threadId, handoff, { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  /** Background work a move with a message waits on can end without a turn of its own. */
  const workCanEnd = (event: OrchestrationV2DomainEvent) =>
    (event.type === "provider-thread.updated" &&
      !backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])) ||
    (event.type === "subagent.updated" && !isOrchestrationV2WorkActive(event.payload.status)) ||
    (event.type === "turn-item.updated" && turnItemUpdateCanEndBackgroundWork(event.payload)) ||
    event.type === "run.background-work-cancelled";

  /** Only a thread whose move waits with a message is worth settling when such work ends. */
  const waitsWithMessage = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.handoff?.state === "pending" && shell.handoff.message !== undefined,
      ),
      Effect.orElseSucceed(() => false),
    );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        const shells = yield* projections.getShellSnapshot().pipe(
          Effect.map((snapshot) => snapshot.threads),
          Effect.orElseSucceed(() => []),
        );
        yield* Effect.forEach(
          shells.filter(
            (shell) => shell.handoff?.state === "pending" || shell.handoff?.state === "departing",
          ),
          (shell) => settle(shell.id),
          { discard: true },
        );
        yield* threads.streamDomainEvents.pipe(
          Stream.filterEffect((event) =>
            workCanEnd(event)
              ? waitsWithMessage(event.threadId)
              : Effect.succeed(
                  (event.type === "run.updated" &&
                    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                      event.payload.status,
                    )) ||
                    // A move with a message that Resume released, or that a run ended under.
                    (event.type === "thread.metadata-updated" &&
                      event.payload.handoff?.state === "pending" &&
                      event.payload.handoff.message !== undefined &&
                      event.payload.handoff.held !== true),
                ),
          ),
          Stream.map((event) => event.threadId),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...recovering.keys()])),
            ),
          ),
          Stream.runForEach(settle),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({ options, propose, start, cancel, adopt, start_, settle });
});

export const layer = Layer.effect(ThreadHandoff, make);
