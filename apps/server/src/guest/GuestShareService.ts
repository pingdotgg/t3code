import {
  type ChatAttachment,
  ChatAttachmentId,
  CommandId,
  GUEST_SHARE_TTL_MS,
  GuestMessageId,
  type GuestRespondRequest,
  GuestShareCreateError,
  type GuestShareCreateInput,
  type GuestShareCreateResult,
  GuestShareId,
  type GuestRedeemRequest,
  type GuestStreamEvent,
  type GuestStopRequest,
  type GuestSubmitRequest,
  guestShareAccess,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
  ThreadId,
  type ThreadGuestShare,
  TurnItemId,
} from "@t3tools/contracts";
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
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import { GUEST_FAILURE } from "../orchestration-v2/GuestShareDecider.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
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
  makeLiveBodyDeduper,
  projectThreadProjectionForWire,
  projectTurnItemForDetail,
  threadStreamEventItem,
} from "../orchestration-v2/WireProjection.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { guestShareView, guestThreadModel } from "./guestView.ts";
import {
  classifyGuestUploads,
  GUEST_UPLOAD_HEADER_BYTES,
  guestHostImageType,
  type GuestUpload,
  matchesImageSignature,
  repliesShowImage,
} from "./guestAttachments.ts";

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
  stale_page: "This page is for an older guest link. Reload it to continue.",
  unavailable: "This item is not available.",
  rejected: "The owner's server rejected this request.",
  empty: "Write a message or attach a file.",
  too_many_files: "Attach up to 4 files to a message.",
  too_large: "Attached files can total up to 10 MB per message.",
  unsupported_file: "This file cannot be attached. Images must be PNG, JPEG, GIF, or WebP.",
  files_busy: GUEST_FAILURE.filesBusy,
  read_only: GUEST_FAILURE.readOnly,
  not_allowed: GUEST_FAILURE.notAllowed,
  answer_too_long: GUEST_FAILURE.answerTooLong,
} as const;

/** What a guest is told. The message comes from `reason`, never from a cause. */
export class GuestShareAccessError extends Schema.TaggedError<GuestShareAccessError>()(
  "GuestShareAccessError",
  {
    reason: Schema.Literals([
      "invalid",
      "inactive",
      "used",
      "busy",
      "stale_page",
      "unavailable",
      "rejected",
      "empty",
      "too_many_files",
      "too_large",
      "unsupported_file",
      "files_busy",
      "read_only",
      "not_allowed",
      "answer_too_long",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return GUEST_ACCESS_MESSAGES[this.reason];
  }
}

const guestFailureReason = (cause: unknown): GuestShareAccessError["reason"] =>
  cause === GUEST_FAILURE.inactive
    ? "inactive"
    : cause === GUEST_FAILURE.used
      ? "used"
      : cause === GUEST_FAILURE.busy
        ? "busy"
        : cause === GUEST_FAILURE.filesBusy
          ? "files_busy"
          : cause === GUEST_FAILURE.readOnly
            ? "read_only"
            : cause === GUEST_FAILURE.notAllowed
              ? "not_allowed"
              : cause === GUEST_FAILURE.answerTooLong
                ? "answer_too_long"
                : "rejected";

const SessionClaims = Schema.Struct({
  kind: Schema.Literal("session"),
  threadId: ThreadId,
  shareId: GuestShareId,
});
type SessionClaims = typeof SessionClaims.Type;
const decodeSessionClaims = Schema.decodeUnknownOption(Schema.fromJsonString(SessionClaims));

const GUEST_APPROVAL_DECISIONS = ["accept", "decline"] as const;

const inactive = new GuestShareAccessError({ reason: "inactive" });
const unavailable = new GuestShareAccessError({ reason: "unavailable" });

export class GuestShareService extends Context.Service<
  GuestShareService,
  {
    readonly create: (
      input: GuestShareCreateInput,
    ) => Effect.Effect<GuestShareCreateResult, GuestShareCreateError>;
    /** Spends an invite and returns the session token for the guest's cookie. */
    readonly redeem: (
      request: GuestRedeemRequest,
    ) => Effect.Effect<
      { readonly token: string; readonly shareId: GuestShareId },
      GuestShareAccessError
    >;
    /** Succeeds while the session can still open its share. */
    readonly check: (session: string) => Effect.Effect<void, GuestShareAccessError>;
    /** Stores the guest's files as the thread's attachments and records the message with them. */
    readonly submit: (
      session: string,
      request: GuestSubmitRequest,
      uploads: ReadonlyArray<GuestUpload>,
    ) => Effect.Effect<void, GuestShareAccessError>;
    /** A full-access guest's Stop, as the owner's: ends the running turn and holds the queue. */
    readonly stop: (
      session: string,
      request: GuestStopRequest,
    ) => Effect.Effect<void, GuestShareAccessError>;
    /** A full-access guest's answer to an approval or question the owner could answer. */
    readonly respond: (
      session: string,
      request: GuestRespondRequest,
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
    /** One item of the shared thread, as the owner's expanded row loads it, without file diffs. */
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

/** A guest sees that a file changed, never the text of the change, whatever its status. */
const withoutFileText = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem => {
  if (item.type !== "file_change") return item;
  const { diffStr: _diff, oldStr: _old, newStr: _new, ...shown } = item;
  return shown;
};
const rowWithoutFileText = <Row extends { readonly item: OrchestrationV2TurnItem }>(
  row: Row,
): Row => ({ ...row, item: withoutFileText(row.item) });

const make = Effect.gen(function* () {
  const observe = yield* HistoryReads.HistoryReads;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const commandOutputs = yield* CommandOutputHub.CommandOutputHub;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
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

  const guestDispatchError = (error: object) =>
    new GuestShareAccessError({
      reason: guestFailureReason("cause" in error ? error.cause : undefined),
    });

  const dispatchGuestCommand = (command: Orchestrator.DispatchCommand) =>
    orchestrator.dispatch(command).pipe(Effect.mapError(guestDispatchError));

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
      DateTime.toEpochMillis(now) >= Date.parse(share.expiresAt) ||
      (kind === "session" && share.guestName === null) ||
      (yield* connectHostname) !== share.host
    ) {
      return yield* inactive;
    }
    return { thread, share };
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
    const now = yield* DateTime.now;
    const expiresAt = DateTime.formatIso(DateTime.add(now, { milliseconds: GUEST_SHARE_TTL_MS }));
    yield* orchestrator
      .dispatch({
        type: "thread.guest-share.open",
        commandId: yield* commandId("open"),
        threadId: input.threadId,
        shareId,
        host,
        expiresAt,
        ...(input.access === undefined ? {} : { access: input.access }),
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
    const { thread, share } = yield* authorize(request.credential, "invite");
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
    return { token, shareId: share.id };
  });

  const check = Effect.fn("GuestShareService.check")(function* (session: string) {
    yield* authorize(session, "session");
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
    const classified = classifyGuestUploads(inspected);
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

  const submit = Effect.fn("GuestShareService.submit")(function* (
    session: string,
    request: GuestSubmitRequest,
    uploads: ReadonlyArray<GuestUpload>,
  ) {
    const { thread, share } = yield* authorize(session, "session");
    if (request.shareId !== share.id) {
      return yield* new GuestShareAccessError({ reason: "stale_page" });
    }
    if (guestShareAccess(share) === "view") {
      return yield* new GuestShareAccessError({ reason: "read_only" });
    }
    if (request.text === "" && uploads.length === 0) {
      return yield* new GuestShareAccessError({ reason: "empty" });
    }
    const attachments = yield* storeUploads(thread.id, uploads);
    const guestMessageId = GuestMessageId.make(yield* random.uuidV4());
    const sendId = guestShareAccess(share) === "full" ? yield* commandId("send") : null;
    const intake: Effect.Effect<void, GuestShareAccessError> =
      sendId !== null
        ? sendDirectly(sendId, thread.id, share.id, guestMessageId, request.text, attachments)
        : dispatchGuestCommand({
            type: "thread.guest-message.submit",
            commandId: yield* commandId("submit"),
            threadId: thread.id,
            shareId: share.id,
            guestMessageId,
            text: request.text,
            ...(attachments.length === 0 ? {} : { attachments }),
          }).pipe(Effect.asVoid);
    yield* intake.pipe(
      Effect.onError(() =>
        // A failure after the message committed must not take the files it now holds. A sent
        // message's files stay with its thread message after the link closes.
        orchestrator
          .getThreadRecords(thread.id, ["messages"], {
            messageIds: sendId === null ? [] : [MessageId.make(sendId)],
          })
          .pipe(
            Effect.flatMap(({ thread: current, messages }) =>
              messages.length > 0 ||
              current.guestShare?.messages.some((message) => message.id === guestMessageId)
                ? Effect.void
                : removeStored(attachments),
            ),
            Effect.ignore,
          ),
      ),
    );
    yield* analytics.record("feature.used", {
      feature: "guest_message.submit",
      variant: attachments.length === 0 ? "text_only" : "with_files",
    });
  });

  /**
   * A full-access guest's message goes through the thread's normal intake as one command, queued
   * behind a running turn in the thread's own modes. Dispatch checks the share again and records
   * the message as sent with the send, so a refusal or interruption leaves nothing waiting.
   */
  const sendDirectly = Effect.fn("GuestShareService.sendDirectly")(function* (
    id: CommandId,
    threadId: ThreadId,
    shareId: GuestShareId,
    guestMessageId: GuestMessageId,
    text: string,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: id,
        threadId,
        messageId: MessageId.make(id),
        // The guest's words ride on `guestActor`; dispatch builds the agent's text from them.
        text: "",
        attachments,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
        guestActor: { shareId, guestMessageId, text },
      })
      .pipe(Effect.mapError(guestDispatchError));
  });

  /** Authorizes a full-access guest acting on the share their page shows. */
  const authorizeFull = Effect.fn("GuestShareService.authorizeFull")(function* (
    session: string,
    shareId: ThreadGuestShare["id"],
  ) {
    const authorized = yield* authorize(session, "session");
    if (shareId !== authorized.share.id) {
      return yield* new GuestShareAccessError({ reason: "stale_page" });
    }
    if (guestShareAccess(authorized.share) !== "full") {
      return yield* new GuestShareAccessError({ reason: "not_allowed" });
    }
    return authorized;
  });

  const stop = Effect.fn("GuestShareService.stop")(function* (
    session: string,
    request: GuestStopRequest,
  ) {
    const { thread, share } = yield* authorizeFull(session, request.shareId);
    yield* dispatchGuestCommand({
      type: "thread.stop",
      commandId: yield* commandId("stop"),
      threadId: thread.id,
      reason: "Stopped by guest",
      guestActor: { shareId: share.id },
    });
  });

  const notAllowed = new GuestShareAccessError({ reason: "not_allowed" });

  const respond = Effect.fn("GuestShareService.respond")(function* (
    session: string,
    request: GuestRespondRequest,
  ) {
    const { thread, share } = yield* authorizeFull(session, request.shareId);
    const { runtimeRequests } = yield* orchestrator
      .getThreadRecords(thread.id, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
      .pipe(Effect.mapError(() => unavailable));
    const pending = runtimeRequests.find(
      (candidate) => candidate.id === request.requestId && candidate.status === "pending",
    );
    if (pending === undefined) return yield* unavailable;
    if (pending.kind === "user_input") {
      if (request.answers === undefined || request.decision !== undefined) return yield* notAllowed;
    } else {
      if (
        pending.kind === "auth_refresh" ||
        pending.kind === "dynamic_tool_call" ||
        request.decision === undefined ||
        request.answers !== undefined
      ) {
        return yield* notAllowed;
      }
      // Raising the thread's access or running a repository's push hooks is the owner's call, and
      // so is an approval whose provider offers no plain approve and decline. An approval whose
      // card cannot be read is treated as one of those.
      const { turnItems } = yield* orchestrator
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["approval_request"],
          turnItemNodeIds: [pending.nodeId],
          messageRoles: [],
        })
        .pipe(Effect.mapError(() => unavailable));
      const item = turnItems.findLast(
        (candidate) => candidate.type === "approval_request" && candidate.requestId === pending.id,
      );
      if (
        item?.type !== "approval_request" ||
        item.fullAccessOverride !== undefined ||
        item.pushHooks !== undefined ||
        (item.options !== undefined &&
          !GUEST_APPROVAL_DECISIONS.every((decision) =>
            item.options?.some((option) => option.decision === decision),
          ))
      ) {
        return yield* notAllowed;
      }
    }
    yield* dispatchGuestCommand({
      type: "runtime-request.respond",
      commandId: yield* commandId("respond"),
      threadId: thread.id,
      requestId: pending.id,
      ...(request.decision === undefined ? {} : { decision: request.decision }),
      ...(request.answers === undefined ? {} : { answers: request.answers }),
      createdBy: "user",
      creationSource: "web",
      guestActor: { shareId: share.id },
    });
  });

  const endsShareFor = (shareId: GuestShareId) => (event: OrchestrationV2DomainEvent) => {
    if (event.type === "thread.archived" || event.type === "thread.deleted") return true;
    const updated = threadOf(event);
    return updated !== null && updated.guestShare?.id !== shareId;
  };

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
    const { thread, share } = yield* authorize(session, "session");
    const dedupeBodies = options?.dedupeBodies === true;
    const textDeltas = options?.textDeltas === true;
    const compactItemBodies = options?.compactItemBodies === true;
    const pruneOffWindowMessages = options?.pruneOffWindowMessages === true;
    const snapshot = yield* orchestrator
      .getThreadSnapshotWindow(thread.id, {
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
    const viewOf = (current: OrchestrationV2AppThread) =>
      guestShareView(current, guestThreadModel(current.modelSelection, providers));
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
            ? { ...item, event: { ...item.event, payload: withoutFileText(item.event.payload) } }
            : item;
        }),
        // A failed read closes the response without `ended`: the browser reconnects, and
        // `authorize` decides whether the link still works.
        Stream.catchCause(() => Stream.empty),
      );
    const untilExpiry = Effect.sleep(
      Math.max(0, Date.parse(share.expiresAt) - DateTime.toEpochMillis(yield* DateTime.now)),
    );
    const bounded = buildBoundedThreadProjection({
      snapshotSequence: snapshot.snapshotSequence,
      projection: projectThreadProjectionForWire({
        ...snapshot.projection,
        turnItems: snapshot.projection.turnItems.map(withoutFileText),
        visibleTurnItems: snapshot.projection.visibleTurnItems.map(rowWithoutFileText),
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
        Stream.merge(live, Stream.fromEffect(Effect.as(untilExpiry, ended)), {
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
    const { item } = yield* threadItem(session, itemId);
    const detail = projectTurnItemForDetail(withoutFileText(item));
    observe?.("guestDetail", [detail]);
    return { item: detail };
  });

  const history = Effect.fn("GuestShareService.history")(function* (
    session: string,
    cursor: string,
    options?: { readonly compactItemBodies?: boolean },
  ) {
    const { thread, share } = yield* authorize(session, "session");
    const page = yield* orchestrator
      .getThreadHistoryPage(thread.id, cursor)
      .pipe(Effect.mapError(() => unavailable));
    rememberSent(
      share.id,
      page.items.map((row) => row.item),
    );
    observe?.("guestHistory", page.items);
    const stripped = { ...page, items: page.items.map(rowWithoutFileText) };
    return options?.compactItemBodies === true ? compactHistoryPageForWire(stripped) : stripped;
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
    const untilExpiry = Effect.sleep(
      Math.max(0, Date.parse(share.expiresAt) - DateTime.toEpochMillis(yield* DateTime.now)),
    );
    return commandOutputs.subscribe({ threadId: item.threadId, itemId: item.id }).pipe(
      // A lost hub stream ends the output; the row reloads it when reopened.
      Stream.catchCause(() => Stream.empty),
      Stream.interruptWhen(Effect.raceAll([shareEnded, untilExpiry, untilRevoked(session)])),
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
      (yield* orchestrator.getThreadRecords(thread.id, ["messages"]).pipe(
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
    submit,
    stop,
    respond,
    stream,
    render,
    item,
    history,
    commandOutput,
    attachment,
    media,
  });
});

export const layer = Layer.effect(GuestShareService, make);
