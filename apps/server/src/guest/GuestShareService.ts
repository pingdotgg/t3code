import {
  CommandId,
  GuestMessageId,
  GuestShareId,
  ThreadId,
  TurnItemId,
  MessageId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts/chatAttachment";
import {
  GuestShareCreateError,
  type GuestShareCreateInput,
  type GuestShareCreateResult,
  type GuestRedeemRequest,
  type GuestSubmitRequest,
  formatGuestAttributedMessage,
  guestSharePermission,
  type GuestSharePermission,
  type GuestSkills,
  isGuestShareExpired,
  type ThreadGuestShare,
} from "@t3tools/contracts/guestShare";
import type { GuestStreamEvent, GuestActionRequest } from "@t3tools/contracts/guestStream";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2DomainEvent,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { base64UrlDecodeUtf8, base64UrlEncode, timingSafeEqualBase64Url } from "../auth/utils.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import {
  attachmentFileExtension,
  createAttachmentId,
  removeAttachmentFiles,
  resolveAttachmentPath,
  resolveAttachmentPathById,
  threadHtmlRenderAttachmentIds,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { CloudManagedEndpointRuntime } from "../cloud/ManagedEndpointRuntime.ts";
import { EnvironmentControl } from "../environmentControl/EnvironmentControl.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import { isProviderSignOutPrompt } from "../orchestration-v2/CommandPolicy.ts";
import { GUEST_FAILURE } from "../orchestration-v2/GuestShareDecider.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  buildBoundedThreadProjection,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
} from "../orchestration-v2/threadHistoryPaging.ts";
import { coalesceThreadLiveStream } from "../orchestration-v2/ThreadLiveEventCoalescer.ts";
import {
  boundedSnapshotResponseFields,
  withLiveTextDeltas,
} from "../orchestration-v2/ThreadStream.ts";
import {
  compactHistoryPageForWire,
  compactThreadStreamItemForWire,
  isToolOutputExpired,
  makeLiveBodyDeduper,
  projectThreadProjectionForWire,
  projectTurnItemForDetail,
  threadStreamEventItem,
} from "../orchestration-v2/WireProjection.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { guestShareView, guestThreadModel, guestThreadProviders } from "./guestView.ts";
import {
  classifyGuestUploads,
  GUEST_UPLOAD_HEADER_BYTES,
  guestHostImageType,
  type GuestUpload,
  matchesImageSignature,
  repliesShowImage,
} from "./guestAttachments.ts";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/shared/inlineSkills";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

const SIGNING_SECRET_NAME = "guest-share-signing-key";
const SHARE_ID_BYTES = 16;
const INVITE_SIGNATURE_BYTES = 16;
// Shares with no open guest stream whose sent image replies are still kept.
const SHARED_THREAD_REPLIES_LIMIT = 64;
// How soon an open read notices that its link stopped working, such as Connect no longer serving
// the host. Closing or replacing the link ends the main stream at once.
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);

const GUEST_ACCESS_MESSAGES = {
  ...GUEST_FAILURE,
  invalid: "This guest link is not valid.",
  view_only: "This guest link is view only.",
  stale_page: "This page is for an older guest link. Reload it to continue.",
  unavailable: "This item is not available.",
  rejected: "The owner's server rejected this request.",
  empty: "Write a message or attach a file.",
  too_long: "This message is too long. Shorten it and try again.",
  policy_blocked: "The owner's policy does not allow this mode.",
  steer_blocked: "Answer the open question before steering this run.",
  too_many_files: "There are too many attached files.",
  too_large: "The upload exceeds the size limit.",
  unsupported_file: "This file cannot be attached. Images must be PNG, JPEG, GIF, or WebP.",
  files_busy: GUEST_FAILURE.filesBusy,
} as const;

/** What a guest is told. The message comes from `reason`, never from a cause. */
export class GuestShareAccessError extends Schema.TaggedError<GuestShareAccessError>()(
  "GuestShareAccessError",
  {
    reason: Schema.Literals([
      "invalid",
      "view_only",
      "inactive",
      "used",
      "busy",
      "stale_page",
      "unavailable",
      "rejected",
      "empty",
      "forbidden",
      "too_long",
      "policy_blocked",
      "steer_blocked",
      "too_many_files",
      "too_large",
      "unsupported_file",
      "files_busy",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return GUEST_ACCESS_MESSAGES[this.reason];
  }
}

function guestFailureReason(
  error:
    | Orchestrator.OrchestratorV2Error
    | ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
): GuestShareAccessError["reason"] {
  switch (error._tag) {
    case "ThreadManagementProviderInstanceDisabledError":
      return "unavailable";
    case "OrchestratorRuntimeModeAboveCeilingError":
    case "OrchestratorThreadAboveModeLimitError":
      return "policy_blocked";
    case "OrchestratorSteerBlockedByQuestionError":
      return "steer_blocked";
    case "OrchestratorDispatchError":
    case "OrchestratorCommandRejectedError":
      switch (error.cause) {
        case GUEST_FAILURE.inactive:
          return "inactive";
        case GUEST_FAILURE.used:
          return "used";
        case GUEST_FAILURE.busy:
          return "busy";
        case GUEST_FAILURE.filesBusy:
          return "files_busy";
        case GUEST_FAILURE.forbidden:
          return "forbidden";
      }
  }
  return "rejected";
}

const SessionClaims = Schema.Struct({
  kind: Schema.Literal("session"),
  threadId: ThreadId,
  shareId: GuestShareId,
});
type SessionClaims = typeof SessionClaims.Type;
const decodeSessionClaims = Schema.decodeUnknownOption(Schema.fromJsonString(SessionClaims));

const inactive = new GuestShareAccessError({ reason: "inactive" });

interface GuestSessionInfo {
  readonly permission: GuestSharePermission;
  readonly expiresAt: ThreadGuestShare["expiresAt"];
}

export class GuestSkillSources extends Context.Service<
  GuestSkillSources,
  {
    readonly workspaceRoot: (projectId: ProjectId) => Effect.Effect<string | undefined>;
    readonly workspaceScanDirectory: (cwd: string) => Effect.Effect<string>;
    readonly provisionedSkills: EnvironmentControl["Service"]["provisionedSkills"];
  }
>()("t3/guest/GuestShareService/GuestSkillSources") {}

export class GuestShareService extends Context.Service<
  GuestShareService,
  {
    readonly create: (
      input: GuestShareCreateInput,
    ) => Effect.Effect<GuestShareCreateResult, GuestShareCreateError>;
    /** Spends an invite and returns the session token for the guest's cookie. */
    readonly redeem: (request: GuestRedeemRequest) => Effect.Effect<
      GuestSessionInfo & {
        readonly token: string;
        readonly shareId: GuestShareId;
      },
      GuestShareAccessError
    >;
    /** Succeeds while the session can still open its share. */
    readonly check: (
      session: string,
      action?: "submit",
    ) => Effect.Effect<GuestSessionInfo, GuestShareAccessError>;
    readonly skills: (session: string) => Effect.Effect<GuestSkills, GuestShareAccessError>;
    readonly act: (
      session: string,
      request: GuestActionRequest,
    ) => Effect.Effect<void, GuestShareAccessError>;
    /** Stores the guest's files as the thread's attachments and records the message with them. */
    readonly submit: (
      session: string,
      request: GuestSubmitRequest,
      uploads: ReadonlyArray<GuestUpload>,
    ) => Effect.Effect<void, GuestShareAccessError>;
    readonly stream: (
      session: string,
      options?: {
        readonly compactTurnItems?: boolean;
        readonly dedupeBodies?: boolean;
        readonly compactIds?: boolean;
        readonly textDeltas?: boolean;
        readonly compactItemBodies?: boolean;
        readonly pruneOffWindowMessages?: boolean;
      },
    ) => Effect.Effect<Stream.Stream<GuestStreamEvent>, GuestShareAccessError>;
    /** The file of an HTML render in the shared thread, and its title. */
    readonly render: (
      session: string,
      itemId: string,
    ) => Effect.Effect<{ readonly path: string; readonly title: string }, GuestShareAccessError>;
    /** One item of the shared thread, as the owner's expanded row loads it. */
    readonly item: (
      session: string,
      itemId: string,
    ) => Effect.Effect<OrchestrationV2GetTurnItemResult, GuestShareAccessError>;
    /** Older turns of the shared thread, as the owner's client pages them. */
    readonly history: (
      session: string,
      cursor: string,
      options?: { readonly compactItemBodies?: boolean },
    ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, GuestShareAccessError>;
    /** A command's output frames, as the owner's expanded row gets them, until the link ends. */
    readonly commandOutput: (
      session: string,
      itemId: string,
    ) => Effect.Effect<Stream.Stream<OrchestrationV2CommandOutputFrame>, GuestShareAccessError>;
    /** A file in the shared thread or one of the share's messages, never a dismissed one's. */
    readonly attachment: (
      session: string,
      attachmentId: string,
    ) => Effect.Effect<
      { readonly path: string; readonly attachment: ChatAttachment },
      GuestShareAccessError
    >;
    /** An image on the host that an agent reply the guest sees shows, and its type. */
    readonly media: (
      session: string,
      path: string,
    ) => Effect.Effect<{ readonly path: string; readonly mimeType: string }, GuestShareAccessError>;
  }
>()("t3/guest/GuestShareService") {}

/** A reply a guest's stream sent, with its image sources once a media request parsed them. */
interface SentReply {
  readonly text: string;
  sources?: ReadonlyArray<string>;
}

/** The thread record an event carries, for the share and the view. */
const threadOf = (event: OrchestrationV2DomainEvent): OrchestrationV2AppThread | null => {
  switch (event.type) {
    case "thread.guest-share-updated":
    case "thread.metadata-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
      return event.payload;
    default:
      return null;
  }
};

/** Guests never see host log paths. Only full access sees the text of a file change. */
const guestTurnItem = (
  item: OrchestrationV2TurnItem,
  permission: GuestSharePermission,
): OrchestrationV2TurnItem => {
  if (item.type === "command_execution" && item.savedOutputPath) {
    return { ...item, savedOutputPath: null };
  }
  if (permission === "full") return item;
  if (item.type !== "file_change") return item;
  const { diffStr: _diff, oldStr: _old, newStr: _new, ...shown } = item;
  return shown;
};
const guestTurnItemRow = <Row extends { readonly item: OrchestrationV2TurnItem }>(
  row: Row,
  permission: GuestSharePermission,
): Row => ({ ...row, item: guestTurnItem(row.item, permission) });

const make = Effect.gen(function* () {
  const observe = yield* HistoryReads.HistoryReads;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const commandOutputs = yield* CommandOutputHub.CommandOutputHub;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const skillSources = yield* GuestSkillSources;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const managedEndpoint = yield* CloudManagedEndpointRuntime;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const analytics = yield* AnalyticsService.AnalyticsService;
  const documents = yield* DocumentText.DocumentText;
  const signer = yield* PayloadSigner.make(SIGNING_SECRET_NAME);
  /** A truncated HMAC keeps invite links short. 128 bits is still far beyond guessing range. */
  const inviteSignature = (shareId: string) =>
    signer.sign(`guest-invite:${shareId}`).pipe(
      Effect.orDie,
      Effect.map((signature) =>
        base64UrlEncode(Buffer.from(signature, "base64url").subarray(0, INVITE_SIGNATURE_BYTES)),
      ),
    );

  // Tokens are derived from the share id, so nothing secret is stored and replacing or closing
  // the share in the thread projection revokes every token for it. An invite is
  // `<shareId>.<signature>` and the thread is looked up by share id; a session token carries
  // signed claims.
  const signInvite = (shareId: GuestShareId) =>
    inviteSignature(shareId).pipe(Effect.map((signature) => `${shareId}.${signature}`));
  const signSession = (claims: SessionClaims) => {
    const payload = base64UrlEncode(JSON.stringify(claims));
    return signer.sign(payload).pipe(
      Effect.orDie,
      Effect.map((signature) => `${payload}.${signature}`),
    );
  };
  const splitToken = (token: string) => {
    const [payload, signature, extra] = token.split(".");
    return payload && signature && extra === undefined ? { payload, signature } : null;
  };
  const verifyInvite = Effect.fn("GuestShareService.verifyInvite")(function* (token: string) {
    const parts = splitToken(token);
    if (parts === null) return Option.none<SessionClaims>();
    const expected = yield* inviteSignature(parts.payload);
    if (!timingSafeEqualBase64Url(parts.signature, expected)) {
      return Option.none<SessionClaims>();
    }
    const shareId = GuestShareId.make(parts.payload);
    const threadId = yield* orchestrator
      .findGuestShareThreadId(shareId)
      .pipe(Effect.mapError(() => inactive));
    return threadId === null
      ? Option.none<SessionClaims>()
      : Option.some<SessionClaims>({ kind: "session", threadId, shareId });
  });
  // Untraced: runs on every guest request, like the Effect.map it replaced.
  const verifySession = Effect.fnUntraced(function* (token: string) {
    const parts = splitToken(token);
    if (parts === null) return Option.none<SessionClaims>();
    if (!(yield* signer.verify(parts.payload, parts.signature).pipe(Effect.orDie))) {
      return Option.none<SessionClaims>();
    }
    return decodeSessionClaims(base64UrlDecodeUtf8(parts.payload));
  });

  // Concurrent requests share one in-flight inspection, never a finished one, so a host that stops
  // serving the link is noticed on the next request. Uninterruptible between publishing the
  // Deferred and settling it: one left unsettled would hang every later guest request.
  let inFlightHostname: Deferred.Deferred<string | null, "retry"> | null = null;
  const connectHostname: Effect.Effect<string | null> = Effect.uninterruptibleMask((restore) => {
    if (inFlightHostname !== null) {
      // The leading request was interrupted: inspect again rather than fail this one.
      return restore(Deferred.await(inFlightHostname)).pipe(
        Effect.catch(() => restore(connectHostname)),
      );
    }
    const deferred = Deferred.makeUnsafe<string | null, "retry">();
    inFlightHostname = deferred;
    return restore(managedEndpoint.inspectConnector).pipe(
      Effect.map((facts) => facts?.hostname ?? null),
      Effect.onExit((exit) => {
        inFlightHostname = null;
        return Exit.isSuccess(exit)
          ? Deferred.succeed(deferred, exit.value)
          : Deferred.fail(deferred, "retry");
      }),
    );
  });
  // A beta: while it is off, no link opens and every guest request is refused.
  const sharingEnabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.guestSharingEnabled),
    Effect.orElseSucceed(() => false),
  );

  const dispatchGuestCommand = (
    command: Parameters<ThreadManagementService.ThreadManagementService["Service"]["dispatch"]>[0],
  ) =>
    threadManagement.dispatch(command).pipe(
      Effect.mapError(
        (error) =>
          new GuestShareAccessError({
            reason: guestFailureReason(error),
            cause: error,
          }),
      ),
    );

  const commandId = (label: string) =>
    random.uuidV4().pipe(
      Effect.map((uuid) => CommandId.make(`server:guest-share:${label}:${uuid}`)),
      Effect.orDie,
    );

  /** Checks a token against the live share: same id, not expired, and Connect still serving it. */
  const authorize = Effect.fn("GuestShareService.authorize")(function* (
    token: string,
    kind: "invite" | "session",
  ) {
    const claims = yield* kind === "invite" ? verifyInvite(token) : verifySession(token);
    if (Option.isNone(claims)) {
      return yield* new GuestShareAccessError({ reason: "invalid" });
    }
    const { thread } = yield* orchestrator
      .getThreadRecords(claims.value.threadId, [])
      .pipe(Effect.mapError(() => inactive));
    const share = thread.guestShare;
    const now = yield* DateTime.now;
    if (
      !(yield* sharingEnabled) ||
      !share ||
      share.id !== claims.value.shareId ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      isGuestShareExpired(share, DateTime.toEpochMillis(now)) ||
      (kind === "session" && share.guestName === null) ||
      (yield* connectHostname) !== share.host
    ) {
      return yield* inactive;
    }
    return { thread, share, permission: guestSharePermission(share) };
  });

  const authorizeSubmission = Effect.fn("GuestShareService.authorizeSubmission")(function* (
    session: string,
  ) {
    const { thread, share, permission } = yield* authorize(session, "session");
    if (permission === "view") return yield* new GuestShareAccessError({ reason: "view_only" });
    return { thread, share, permission };
  });

  const create = Effect.fn("GuestShareService.create")(function* (input: GuestShareCreateInput) {
    if (!(yield* sharingEnabled)) {
      return yield* new GuestShareCreateError({ reason: "disabled" });
    }
    const host = yield* connectHostname;
    if (host === null) {
      return yield* new GuestShareCreateError({ reason: "connect_unavailable" });
    }
    const shareId = GuestShareId.make(base64UrlEncode(yield* random.randomBytes(SHARE_ID_BYTES)));
    yield* threadManagement
      .dispatch({
        type: "thread.guest-share.open",
        permission: input.permission ?? "approval",
        commandId: yield* commandId("open"),
        threadId: input.threadId,
        shareId,
        host,
        expiresAt: null,
      })
      .pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
        Effect.mapError(() => new GuestShareCreateError({ reason: "thread_unavailable" })),
      );
    const { thread } = yield* orchestrator.getThreadRecords(input.threadId, []).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error that carries only a reason code clients match on
      Effect.mapError(() => new GuestShareCreateError({ reason: "read_failed" })),
    );
    if (!thread.guestShare || thread.guestShare.id !== shareId) {
      return yield* new GuestShareCreateError({ reason: "changed" });
    }
    const credential = yield* signInvite(shareId);
    return { url: `https://${host}/guest#${credential}`, share: thread.guestShare };
  });

  const redeem = Effect.fn("GuestShareService.redeem")(function* (request: GuestRedeemRequest) {
    const { thread, share, permission } = yield* authorize(request.credential, "invite");
    yield* dispatchGuestCommand({
      type: "thread.guest-share.redeem",
      commandId: yield* commandId("redeem"),
      threadId: thread.id,
      shareId: share.id,
      guestName: request.name,
    });
    // Guests have no client connection, so their events carry no surface.
    yield* analytics.record("feature.used", { feature: "guest_share.join" });
    const token = yield* signSession({ kind: "session", threadId: thread.id, shareId: share.id });
    return { token, shareId: share.id, permission, expiresAt: share.expiresAt };
  });

  const check = Effect.fn("GuestShareService.check")(function* (
    session: string,
    action?: "submit",
  ) {
    const { share, permission } = yield* action === "submit"
      ? authorizeSubmission(session)
      : authorize(session, "session");
    return { permission, expiresAt: share.expiresAt };
  });

  const skills = Effect.fn("GuestShareService.skills")(function* (session: string) {
    const { thread, permission } = yield* authorize(session, "session");
    if (permission !== "trusted" && permission !== "full") return yield* forbidden;
    const { instanceId } = thread.modelSelection;
    const cwd =
      thread.worktreePath ??
      (thread.projectId === null ? undefined : yield* skillSources.workspaceRoot(thread.projectId));
    const providers =
      cwd === undefined
        ? yield* providerRegistry.getProviders
        : yield* providerRegistry.refreshWorkspaceSnapshot({
            instanceId,
            cwd,
            scanCwd: yield* skillSources.workspaceScanDirectory(cwd),
          });
    const provider = providers.find((candidate) => candidate.instanceId === instanceId);
    if (!provider?.enabled) return [];
    const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(() => unavailable));
    const project = resolveProjectSettings(settings, thread.projectId);
    const { disabledSkills } = applyThreadToolOverrides(project.settings, thread.toolOverrides);
    const available = resolveProviderSkillsForCwd(
      provider,
      cwd,
      yield* skillSources.provisionedSkills,
    );
    return dedupeProviderSkillsByName(available.filter(isProviderSkillUserInvocable))
      .filter((skill) => !isSkillDisabled(disabledSkills, skill.name))
      .map(({ name, displayName }) => ({ name, ...(displayName ? { displayName } : {}) }));
  });

  const uploadFailed = new GuestShareAccessError({ reason: "rejected" });
  const removeStored = (attachments: ReadonlyArray<ChatAttachment>) =>
    Effect.forEach(
      attachments,
      (attachment) => {
        const path = resolveAttachmentPath({ attachmentsDir, attachment });
        return path === null
          ? Effect.void
          : removeAttachmentFiles(fileSystem, path).pipe(Effect.ignore);
      },
      { discard: true },
    );

  /**
   * Checks the files and stores them as the thread's attachments, so a message can wait longer
   * than the day the pending-upload sweep allows. Send uses them as they are; dismissing the
   * message or ending the share deletes them.
   */
  const storeUploads = Effect.fn("GuestShareService.storeUploads")(function* (
    threadId: ThreadId,
    uploads: ReadonlyArray<GuestUpload>,
    permission: GuestSharePermission,
  ) {
    const inspected = yield* Effect.forEach(uploads, (upload) =>
      Effect.gen(function* () {
        const info = yield* fileSystem.stat(upload.path);
        const file = yield* fileSystem.open(upload.path, { flag: "r" });
        const header = Option.getOrElse(
          yield* file.readAlloc(GUEST_UPLOAD_HEADER_BYTES),
          () => new Uint8Array(),
        );
        return { ...upload, sizeBytes: Number(info.size), header };
      }).pipe(
        Effect.scoped,
        Effect.mapError(() => uploadFailed),
      ),
    );
    const classified = classifyGuestUploads(inspected, permission);
    if (!classified.ok) return yield* new GuestShareAccessError({ reason: classified.reason });
    const stored: Array<ChatAttachment> = [];
    yield* Effect.forEach(
      classified.attachments,
      (draft, index) =>
        Effect.gen(function* () {
          const id = createAttachmentId(
            threadId,
            draft.type === "file" ? attachmentFileExtension(draft.name) : undefined,
          );
          if (id === null) return yield* uploadFailed;
          const attachment: ChatAttachment = { ...draft, id: ChatAttachmentId.make(id) };
          const path = resolveAttachmentPath({ attachmentsDir, attachment });
          if (path === null) return yield* uploadFailed;
          yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
          yield* fileSystem.copyFile(uploads[index]!.path, path);
          stored.push(attachment);
          yield* documents.ensure(path);
        }).pipe(Effect.mapError(() => uploadFailed)),
      { discard: true },
    ).pipe(Effect.onError(() => removeStored(stored)));
    return stored;
  });

  const unavailable = new GuestShareAccessError({ reason: "unavailable" });
  const forbidden = new GuestShareAccessError({ reason: "forbidden" });
  const tooLong = new GuestShareAccessError({ reason: "too_long" });

  const checkProvider = Effect.fn("GuestShareService.checkProvider")(function* (
    selection: ModelSelection,
    currentInstanceId: ModelSelection["instanceId"],
  ) {
    const providers = yield* providerRegistry.getProviders;
    if (
      !guestThreadProviders(providers, currentInstanceId).some(
        (provider) => provider.instanceId === selection.instanceId,
      )
    ) {
      return yield* unavailable;
    }
  });

  const act = Effect.fn("GuestShareService.act")(function* (
    session: string,
    request: GuestActionRequest,
  ) {
    const { thread, share, permission } = yield* authorize(session, "session");
    const { shareId, ...action } = request;
    if (shareId !== share.id) return yield* new GuestShareAccessError({ reason: "stale_page" });
    if (permission !== "full") return yield* forbidden;
    if (action.type === "thread.model_selection.set")
      yield* checkProvider(action.modelSelection, thread.modelSelection.instanceId);
    if (
      action.type === "queued_run.edit" &&
      expandAssistantCitationsForProvider(action.text).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
    ) {
      return yield* tooLong;
    }
    yield* dispatchGuestCommand({
      type: "thread.guest-share.act",
      commandId: yield* commandId("act"),
      threadId: thread.id,
      shareId,
      action,
    });
  });

  const submit = Effect.fn("GuestShareService.submit")(function* (
    session: string,
    request: GuestSubmitRequest,
    uploads: ReadonlyArray<GuestUpload>,
  ) {
    const { thread, share, permission } = yield* authorizeSubmission(session);
    const { shareId, text, dispatchMode, deliveryIntent, explicitQueue, modelSelection } = request;
    if (shareId !== share.id) return yield* new GuestShareAccessError({ reason: "stale_page" });
    if (
      permission !== "full" &&
      (dispatchMode !== undefined ||
        deliveryIntent !== undefined ||
        explicitQueue !== undefined ||
        modelSelection !== undefined)
    ) {
      return yield* forbidden;
    }
    if (text === "" && uploads.length === 0) {
      return yield* new GuestShareAccessError({ reason: "empty" });
    }
    const prompt =
      permission === "full"
        ? text
        : formatGuestAttributedMessage(permission, share.guestName ?? "Guest", text);
    if (expandAssistantCitationsForProvider(prompt).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      return yield* tooLong;
    }
    if (modelSelection !== undefined)
      yield* checkProvider(modelSelection, thread.modelSelection.instanceId);
    const base = {
      commandId: yield* commandId("submit"),
      threadId: thread.id,
      shareId,
      guestMessageId: GuestMessageId.make(yield* random.uuidV4()),
      text,
    };
    const attachments = yield* storeUploads(thread.id, uploads, permission);
    yield* Effect.gen(function* () {
      if (permission !== "full") {
        return yield* dispatchGuestCommand({
          ...base,
          type: "thread.guest-message.submit",
          ...(attachments.length === 0 ? {} : { attachments }),
        });
      }
      if (isProviderSignOutPrompt({ text, attachments })) return yield* forbidden;
      return yield* dispatchGuestCommand({
        ...base,
        type: "thread.guest-message.send-direct",
        messageId: MessageId.make(yield* random.uuidV4()),
        attachments,
        dispatchMode: { type: dispatchMode ?? "start_immediately" },
        deliveryIntent:
          deliveryIntent ?? (dispatchMode === "queue_after_active" ? undefined : "auto"),
        explicitQueue,
        modelSelection,
      });
    }).pipe(Effect.onError(() => removeStored(attachments)));
    yield* analytics.record("feature.used", {
      feature: "guest_message.submit",
      variant: attachments.length === 0 ? "text_only" : "with_files",
    });
  });

  const endsShareFor = (shareId: GuestShareId) => (event: OrchestrationV2DomainEvent) => {
    if (event.type === "thread.archived" || event.type === "thread.deleted") return true;
    const updated = threadOf(event);
    return updated !== null && updated.guestShare?.id !== shareId;
  };

  const waitForExpiry = (expiresAt: string) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        Effect.sleep(Math.max(0, Date.parse(expiresAt) - DateTime.toEpochMillis(now))),
      ),
    );

  /** Completes once the session no longer opens its share, so open reads end with it. */
  const untilRevoked = (session: string) =>
    authorize(session, "session").pipe(
      Effect.repeat(Schedule.spaced(ACCESS_RECHECK_INTERVAL)),
      Effect.ignore,
    );

  // The image replies each share's guest stream has sent, in its opening snapshot or live, so an
  // image loads while the guest's page can show its reply, inherited ones included. Keyed by
  // share, so a new link on the thread starts empty. A share with an open stream keeps its
  // record; past the limit, closed ones are dropped.
  const sentImageReplies = new Map<
    GuestShareId,
    { openStreams: number; readonly replies: Map<string, SentReply> }
  >();
  const sentRecord = (shareId: GuestShareId) => {
    let record = sentImageReplies.get(shareId);
    if (record === undefined) {
      record = { openStreams: 0, replies: new Map() };
      sentImageReplies.set(shareId, record);
      for (const [id, other] of sentImageReplies) {
        if (sentImageReplies.size <= SHARED_THREAD_REPLIES_LIMIT) break;
        if (other.openStreams === 0 && id !== shareId) sentImageReplies.delete(id);
      }
    }
    return record;
  };
  const rememberSent = (shareId: GuestShareId, items: Iterable<OrchestrationV2TurnItem>) => {
    for (const item of items) {
      if (item.type !== "assistant_message") continue;
      const key = `${item.threadId}\u0000${item.id}`;
      // Only replies with image syntax can show an image. One edited to drop its images stops
      // allowing them.
      if (item.text.includes("![") || /<img/i.test(item.text)) {
        sentRecord(shareId).replies.set(key, { text: item.text });
      } else {
        sentImageReplies.get(shareId)?.replies.delete(key);
      }
    }
  };

  /**
   * The thread as the owner's thread subscription sends it: a bounded snapshot, then the same
   * wire events, batched the same way. Only the share's own state is added.
   */
  const stream = Effect.fn("GuestShareService.stream")(function* (
    session: string,
    options?: {
      readonly compactTurnItems?: boolean;
      readonly dedupeBodies?: boolean;
      readonly compactIds?: boolean;
      readonly textDeltas?: boolean;
      readonly compactItemBodies?: boolean;
      readonly pruneOffWindowMessages?: boolean;
    },
  ) {
    const { thread, share, permission } = yield* authorize(session, "session");
    const dedupeBodies = options?.dedupeBodies === true;
    const textDeltas = options?.textDeltas === true;
    const compactItemBodies = options?.compactItemBodies === true;
    const pruneOffWindowMessages = options?.pruneOffWindowMessages === true;
    const snapshot = yield* orchestrator
      .getThreadSnapshotWindow(thread.id, {
        forWire: true,
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        pruneOffWindowMessages,
      })
      .pipe(Effect.mapError(() => inactive));
    // The share can end between authorize and this read; the live tail starts after it.
    if (
      snapshot.projection.thread.guestShare?.id !== share.id ||
      snapshot.projection.thread.archivedAt !== null ||
      snapshot.projection.thread.deletedAt !== null
    ) {
      return yield* inactive;
    }
    // Read once; a provider configured mid-share shows after the guest reconnects.
    const providers = yield* providerRegistry.getProviders;
    const visibleProviders =
      permission === "full"
        ? guestThreadProviders(providers, snapshot.projection.thread.modelSelection.instanceId)
        : [];
    const viewOf = (current: OrchestrationV2AppThread) =>
      guestShareView(
        current,
        guestThreadModel(current.modelSelection, providers),
        visibleProviders,
        serverSettings.managedPolicy?.limits?.maxRuntimeMode ?? null,
      );
    const initialView = viewOf(snapshot.projection.thread);
    if (initialView === null) return yield* inactive;
    observe?.("guestWindow", snapshot.projection.visibleTurnItems);

    const ended: GuestStreamEvent = { type: "ended" };
    const endsShare = endsShareFor(share.id);
    const liveThreadItems: Stream.Stream<OrchestrationV2ThreadStreamItem> = orchestrator
      .streamStoredEventsFrom({ threadId: thread.id, afterSequence: snapshot.snapshotSequence })
      .pipe(
        Stream.map(threadStreamEventItem),
        // Ending the source here flushes what the coalescer holds, so `ended` is not held back.
        Stream.takeUntil((item) => endsShare(item.event)),
        coalesceThreadLiveStream,
        Stream.filter(
          (item): item is Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }> =>
            item.kind === "event",
        ),
        Stream.map((item) => {
          if (endsShare(item.event)) return item;
          if (item.event.type === "turn-item.updated") rememberSent(share.id, [item.event.payload]);
          return item.event.type === "turn-item.updated"
            ? {
                ...item,
                event: { ...item.event, payload: guestTurnItem(item.event.payload, permission) },
              }
            : item;
        }),
        // A failed read closes the response without `ended`: the browser reconnects, and
        // `authorize` decides whether the link still works.
        Stream.catchCause(() => Stream.empty),
      );
    const untilExpiry = share.expiresAt === null ? null : waitForExpiry(share.expiresAt);
    const bounded = buildBoundedThreadProjection({
      snapshotSequence: snapshot.snapshotSequence,
      projection: projectThreadProjectionForWire({
        ...snapshot.projection,
        turnItems: snapshot.projection.turnItems.map((item) => guestTurnItem(item, permission)),
        visibleTurnItems: snapshot.projection.visibleTurnItems.map((row) =>
          guestTurnItemRow(row, permission),
        ),
      }),
      pruneOffWindowMessages,
    });
    const openingSnapshot: OrchestrationV2ThreadStreamItem = {
      kind: "snapshot",
      snapshotSequence: snapshot.snapshotSequence,
      ...boundedSnapshotResponseFields({
        bounded,
        compactTurnItems: options?.compactTurnItems === true,
        dedupeBodies,
        compactIds: options?.compactIds === true,
        compactItemBodies,
      }),
    };
    const withWireEncoding = <E, R>(
      items: Stream.Stream<OrchestrationV2ThreadStreamItem, E, R>,
    ) => {
      const withDeltas = textDeltas ? withLiveTextDeltas(items) : items;
      const compacted = compactItemBodies
        ? Stream.map(withDeltas, compactThreadStreamItemForWire)
        : withDeltas;
      return dedupeBodies
        ? Stream.suspend(() => Stream.map(compacted, makeLiveBodyDeduper()))
        : compacted;
    };
    const live: Stream.Stream<GuestStreamEvent> = Stream.succeed(openingSnapshot).pipe(
      Stream.concat(liveThreadItems),
      withWireEncoding,
      // `openingSnapshot` is emitted in `opening` below; passing it through here seeds delta/dedupe state.
      Stream.drop(1),
      Stream.map((item): ReadonlyArray<GuestStreamEvent> => {
        if (item.kind === "event") {
          if (endsShare(item.event)) return [ended];
          const updated = threadOf(item.event);
          const view = updated === null ? null : viewOf(updated);
          if (view !== null) {
            return [
              { type: "thread", item },
              { type: "view", view },
            ];
          }
        }
        return [{ type: "thread", item }];
      }),
      Stream.flattenIterable,
    );
    const opening: ReadonlyArray<GuestStreamEvent> = [
      { type: "view", view: initialView },
      { type: "thread", item: openingSnapshot },
    ];
    const events = Stream.fromIterable(opening).pipe(
      Stream.concat(
        untilExpiry === null
          ? live
          : Stream.merge(live, Stream.fromEffect(Effect.as(untilExpiry, ended)), {
              haltStrategy: "either",
            }),
      ),
      Stream.takeUntil((event) => event.type === "ended"),
      // Unlinking T3 Connect closes it quietly, so a tunnel that comes back on the same host
      // keeps the guest in. Turning the beta off closes it the same way. Closing and expiry end
      // it above, with `ended`.
      Stream.interruptWhen(
        Effect.all([connectHostname, sharingEnabled]).pipe(
          Effect.repeat({
            schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
            until: ([host, enabled]) => host !== share.host || !enabled,
          }),
        ),
      ),
    );
    // The record is opened and counted when the stream runs, paired with its release, so a
    // response whose body never runs (HEAD) touches nothing.
    return Stream.unwrap(
      Effect.acquireRelease(
        Effect.sync(() => {
          const record = sentRecord(share.id);
          record.openStreams += 1;
          // Register before `dedupeBodies` blanks matching assistant reply text on the wire.
          rememberSent(
            share.id,
            bounded.projection.visibleTurnItems.map((row) => row.item),
          );
          return record;
        }),
        (record) =>
          Effect.sync(() => {
            record.openStreams -= 1;
          }),
      ).pipe(Effect.as(events)),
    );
  });

  /** An item of the shared thread, read after the session check. */
  const threadItem = Effect.fn("GuestShareService.threadItem")(function* (
    session: string,
    itemId: string,
  ) {
    const { thread, share } = yield* authorize(session, "session");
    const id = TurnItemId.make(itemId);
    const item =
      (yield* orchestrator
        .getTurnItem({ threadId: thread.id, itemId: id })
        .pipe(Effect.mapError(() => unavailable))) ??
      // A fork shows its source's earlier items, which stay in the source thread.
      (thread.forkedFrom === null
        ? null
        : yield* orchestrator.getTimelinePage(thread.id, { itemId: id, limit: 1 }).pipe(
            Effect.map((page) => page.items[0]?.item ?? null),
            Effect.mapError(() => unavailable),
          ));
    return item === null ? yield* unavailable : { thread, share, item };
  });

  const render = Effect.fn("GuestShareService.render")(function* (session: string, itemId: string) {
    const { item } = yield* threadItem(session, itemId);
    if (item.type !== "dynamic_tool") return yield* unavailable;
    const reference = htmlRenderFromToolItem(item);
    const [attachmentId] = threadHtmlRenderAttachmentIds(item.threadId, [item]);
    const path =
      attachmentId === undefined
        ? null
        : resolveAttachmentPathById({ attachmentsDir, attachmentId });
    if (reference === undefined || path === null) return yield* unavailable;
    return { path, title: reference.title };
  });

  const item = Effect.fn("GuestShareService.item")(function* (session: string, itemId: string) {
    const { item, share } = yield* threadItem(session, itemId);
    if (isToolOutputExpired(item)) return yield* unavailable;
    const detail = projectTurnItemForDetail(guestTurnItem(item, guestSharePermission(share)));
    observe?.("guestDetail", [detail]);
    return { item: detail };
  });

  const history = Effect.fn("GuestShareService.history")(function* (
    session: string,
    cursor: string,
    options?: { readonly compactItemBodies?: boolean },
  ) {
    const { thread, share, permission } = yield* authorize(session, "session");
    const page = yield* orchestrator
      .getThreadHistoryPage(thread.id, cursor)
      .pipe(Effect.mapError(() => unavailable));
    rememberSent(
      share.id,
      page.items.map((row) => row.item),
    );
    observe?.("guestHistory", page.items);
    const visible = {
      ...page,
      items: page.items.map((row) => guestTurnItemRow(row, permission)),
    };
    return options?.compactItemBodies === true ? compactHistoryPageForWire(visible) : visible;
  });

  const commandOutput = Effect.fn("GuestShareService.commandOutput")(function* (
    session: string,
    itemId: string,
  ) {
    const { thread, share, item } = yield* threadItem(session, itemId);
    if (item.type !== "command_execution") return yield* unavailable;
    const afterSequence = yield* orchestrator
      .getThreadEventSequence(thread.id)
      .pipe(Effect.mapError(() => unavailable));
    // A share that ends before the cursor is read fails this check; one that ends after it ends
    // `shareEnded`.
    yield* authorize(session, "session");
    const endsShare = endsShareFor(share.id);
    const shareEnded = orchestrator
      .streamStoredEventsFrom({ threadId: thread.id, afterSequence })
      .pipe(
        Stream.filter((stored) => endsShare(stored.event)),
        Stream.runHead,
        Effect.ignore,
      );
    const untilExpiry = share.expiresAt === null ? null : waitForExpiry(share.expiresAt);
    return commandOutputs.subscribe({ threadId: item.threadId, itemId: item.id }).pipe(
      Stream.map((frame) => (frame.savedOutputPath ? { ...frame, savedOutputPath: null } : frame)),
      // A lost hub stream ends the output; the row reloads it when reopened.
      Stream.catchCause(() => Stream.empty),
      Stream.interruptWhen(
        Effect.raceAll([
          shareEnded,
          untilRevoked(session),
          ...(untilExpiry === null ? [] : [untilExpiry]),
        ]),
      ),
    );
  });

  const attachment = Effect.fn("GuestShareService.attachment")(function* (
    session: string,
    attachmentId: string,
  ) {
    const { thread, share } = yield* authorize(session, "session");
    // A dismissed message's files are deleted with it.
    const fromShare = share.messages
      .flatMap((message) => (message.status === "dismissed" ? [] : (message.attachments ?? [])))
      .find((candidate) => candidate.id === attachmentId);
    const found =
      fromShare ??
      (yield* orchestrator
        .getThreadRecords(thread.id, ["messages"], { messageAttachmentId: attachmentId })
        .pipe(
          Effect.map(({ messages }) =>
            messages
              .flatMap((message) => message.attachments ?? [])
              .find((candidate) => candidate.id === attachmentId),
          ),
          Effect.mapError(() => unavailable),
        )) ??
      // A fork shows its source's earlier messages, which stay in the source thread.
      (thread.forkedFrom === null
        ? undefined
        : yield* orchestrator.getTimelinePage(thread.id, { attachmentId, limit: 1 }).pipe(
            Effect.map(({ items }) =>
              items
                .flatMap(({ item }) => (item.type === "user_message" ? item.attachments : []))
                .find((candidate) => candidate.id === attachmentId),
            ),
            Effect.mapError(() => unavailable),
          ));
    const path =
      found === undefined ? null : resolveAttachmentPath({ attachmentsDir, attachment: found });
    if (found === undefined || path === null) return yield* unavailable;
    const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
    return exists ? { path, attachment: found } : yield* unavailable;
  });

  const media = Effect.fn("GuestShareService.media")(function* (session: string, path: string) {
    const { share } = yield* authorize(session, "session");
    const mimeType = guestHostImageType(path);
    if (mimeType === null) return yield* unavailable;
    const sent = [...(sentImageReplies.get(share.id)?.replies.values() ?? [])];
    if (sent.length === 0) return yield* unavailable;
    const { chatMarkdownImageSources } = yield* Effect.promise(
      () => import("@t3tools/shared/markdownPipeline"),
    );
    // Each sent reply is parsed once, on the first request that needs it.
    if (
      !repliesShowImage(
        path,
        sent,
        (reply) => (reply.sources ??= chatMarkdownImageSources(reply.text)),
      )
    ) {
      return yield* unavailable;
    }
    // The bytes must be the image the name says, as for a guest's own upload.
    const header = yield* fileSystem.open(path, { flag: "r" }).pipe(
      Effect.flatMap((file) => file.readAlloc(GUEST_UPLOAD_HEADER_BYTES)),
      Effect.scoped,
      Effect.mapError(() => unavailable),
    );
    if (Option.isNone(header) || !matchesImageSignature(mimeType, header.value)) {
      return yield* unavailable;
    }
    return { path, mimeType };
  });

  return GuestShareService.of({
    create,
    redeem,
    check,
    skills,
    act,
    submit,
    stream,
    render,
    item,
    history,
    commandOutput,
    attachment,
    media,
  });
});

const layerSkillSourcesFromServer = Layer.effect(
  GuestSkillSources,
  Effect.gen(function* () {
    const projects = yield* ProjectService;
    const environmentControl = yield* EnvironmentControl;
    return GuestSkillSources.of({
      workspaceRoot: Effect.fn("GuestSkillSources.workspaceRoot")(function* (projectId) {
        return yield* projects.getById(projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        );
      }),
      workspaceScanDirectory: projects.workspaceScanDirectory,
      provisionedSkills: environmentControl.provisionedSkills,
    });
  }),
);

export const layerWithSkillSources = Layer.effect(GuestShareService, make);

export const layer = layerWithSkillSources.pipe(Layer.provide(layerSkillSourcesFromServer));
