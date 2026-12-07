import {
  LAN_GROUP_ATTACHMENTS_TOTAL_MAX_BYTES,
  LAN_GROUP_MESSAGE_MAX_LENGTH,
  LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT,
  LanGroupActor,
  LanGroupAttachment,
  LanGroupAttachmentId,
  LanGroupError,
  LanGroupEvent,
  type LanGroupAiStatus,
  LanGroupId,
  type LanGroupInfo,
  type LanGroupMember,
  type LanGroupMemberClient,
  LanGroupMemberId,
  type LanGroupMemberRole,
  LanGroupMention,
  LanGroupMentionSpan,
  type LanGroupMessage,
  LanGroupMessageCard,
  LanGroupMessageId,
  type LanGroupTaskId,
  type LanGroupCommandResult,
  LanGroupCommandResult as LanGroupCommandResultSchema,
  ModelSelection,
  ProjectId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  type LanGroupAttachmentData,
  LanGroupBus,
  type LanGroupPostMessageInput,
} from "../ports/LanGroupBus.ts";
import { ensureLanGroupHostSchema } from "./schema.ts";

/** One event of a hosted group as it is delivered: to everyone, or only to `to`. */
export interface HubEvent {
  readonly groupId: LanGroupId;
  readonly seq: number;
  readonly to: LanGroupMemberId | null;
  readonly event: LanGroupEvent;
}

/** A member as the host checks it on every request. */
export interface MemberState {
  readonly groupId: LanGroupId;
  readonly memberId: LanGroupMemberId;
  readonly name: string;
  readonly role: LanGroupMemberRole;
  readonly client: LanGroupMemberClient;
  readonly credentialVersion: number;
  readonly removed: boolean;
}

export interface HostedGroup {
  readonly groupId: LanGroupId;
  readonly name: string;
  readonly ownerMemberId: LanGroupMemberId;
}

export interface GroupView {
  readonly group: LanGroupInfo;
  readonly members: ReadonlyArray<LanGroupMember>;
  readonly messages: ReadonlyArray<LanGroupMessage>;
  readonly lastSeq: number;
  readonly readSeq: number;
}

export const EVENT_LOG_KEEP = 2_000;
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_KEEP_MS = 24 * 60 * 60 * 1000;
const INVITE_CODE_BYTES = 18;
/** A chat file no message took within this long is deleted. */
const STAGED_ATTACHMENT_KEEP_MS = 24 * 60 * 60 * 1000;
const MIB = 1024 * 1024;

type AttachmentPurpose = "message" | "screenshot";

interface GroupRow {
  readonly group_id: string;
  readonly name: string;
  readonly owner_member_id: string;
  readonly group_ai_project_id: string | null;
  readonly group_ai_project_label: string | null;
  readonly direct_commanders_json: string;
  readonly group_ai_settings_json: string;
  readonly last_seq: number;
  readonly created_at: string;
}

interface MemberRow {
  readonly group_id: string;
  readonly member_id: string;
  readonly name: string;
  readonly role: string;
  readonly client: string;
  readonly credential_version: number;
  readonly ai_offered: number;
  readonly ai_status: string;
  readonly read_seq: number;
  readonly joined_at: string;
  readonly removed_at: string | null;
}

interface MessageRow {
  readonly message_id: string;
  readonly seq: number;
  readonly author_json: string;
  readonly text: string;
  readonly mentions_json: string;
  readonly reply_to: string | null;
  readonly card_json: string | null;
  readonly attachments_json: string;
  readonly mention_spans_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface AttachmentRow {
  readonly attachment_id: string;
  readonly name: string;
  readonly mime_type: string;
  readonly bytes: number;
  readonly data: Uint8Array;
  readonly uploaded_by: string;
  readonly purpose: string;
  readonly message_id: string | null;
  readonly created_at: string;
}

const GroupAiSettings = Schema.Struct({
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  trustedDispatchers: Schema.optional(Schema.Array(LanGroupMemberId)),
  requesterMayApprove: Schema.optional(Schema.Boolean),
});
type GroupAiSettings = typeof GroupAiSettings.Type;
const GroupAiSettingsJson = Schema.fromJsonString(GroupAiSettings);
const decodeGroupAiSettings = Schema.decodeUnknownEffect(GroupAiSettingsJson);
const encodeGroupAiSettings = Schema.encodeEffect(GroupAiSettingsJson);
const MemberIds = Schema.fromJsonString(Schema.Array(LanGroupMemberId));
const ActorJson = Schema.fromJsonString(LanGroupActor);
const MentionsJson = Schema.fromJsonString(Schema.Array(LanGroupMention));
const CardJson = Schema.fromJsonString(LanGroupMessageCard);
const AttachmentsJson = Schema.fromJsonString(Schema.Array(LanGroupAttachment));
const MentionSpansJson = Schema.fromJsonString(Schema.Array(LanGroupMentionSpan));
const EventJson = Schema.fromJsonString(LanGroupEvent);
const ResultJson = Schema.fromJsonString(LanGroupCommandResultSchema);
const decodeMemberIds = Schema.decodeUnknownEffect(MemberIds);
const encodeMemberIds = Schema.encodeEffect(MemberIds);
const decodeActor = Schema.decodeUnknownEffect(ActorJson);
const encodeActor = Schema.encodeEffect(ActorJson);
const decodeMentions = Schema.decodeUnknownEffect(MentionsJson);
const encodeMentions = Schema.encodeEffect(MentionsJson);
const decodeCard = Schema.decodeUnknownEffect(CardJson);
const encodeCard = Schema.encodeEffect(CardJson);
const decodeAttachments = Schema.decodeUnknownEffect(AttachmentsJson);
const encodeAttachments = Schema.encodeEffect(AttachmentsJson);
const decodeMentionSpans = Schema.decodeUnknownEffect(MentionSpansJson);
const encodeMentionSpans = Schema.encodeEffect(MentionSpansJson);
const decodeEvent = Schema.decodeUnknownEffect(EventJson);
const encodeEvent = Schema.encodeEffect(EventJson);
const decodeResult = Schema.decodeUnknownEffect(ResultJson);
const encodeResult = Schema.encodeEffect(ResultJson);

const notFound = (message: string) => new LanGroupError({ message, code: "not-found" });
const invalid = (message: string) => new LanGroupError({ message, code: "invalid" });

/** Store failures reach callers as `unavailable`; the cause goes to the log. */
const storeFailure =
  (what: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, LanGroupError, R> =>
    effect.pipe(
      Effect.tapError((cause) => Effect.logWarning(`LAN group store could not ${what}`, cause)),
      Effect.mapError(
        () => new LanGroupError({ message: `Could not ${what}.`, code: "unavailable" }),
      ),
    );

/** Like `storeFailure`, for a transaction whose body already fails with LanGroupError. */
const transactionFailure =
  (what: string) =>
  <A, R>(
    effect: Effect.Effect<A, LanGroupError | SqlError.SqlError | Schema.SchemaError, R>,
  ): Effect.Effect<A, LanGroupError, R> =>
    effect.pipe(
      Effect.catchTags({
        SqlError: (cause) => storeFailure(what)(Effect.fail(cause)),
        SchemaError: (cause) => storeFailure(what)(Effect.fail(cause)),
      }),
    );

/** The `card_key` a card is found by. */
const cardKey = (card: LanGroupMessageCard): string => {
  switch (card.type) {
    case "task-draft":
      return `task-draft:${card.draftId}`;
    case "task-progress":
      return `task-progress:${card.taskId}`;
    case "member-event":
      return `member-event:${card.event}:${card.memberId}`;
    case "job-request":
      return `job-request:${card.jobId}:${card.requestId}`;
    case "task-change":
      return `task-change:${card.proposalId}`;
  }
};

const memberText = { joined: "joined the group", left: "left the group", removed: "was removed" };

const aiStatus = (value: string): LanGroupAiStatus =>
  value === "working" || value === "offline" ? value : "idle";

export class LanGroupHostStore extends Context.Service<
  LanGroupHostStore,
  {
    /** Every committed event of every hosted group, once each, in sequence order per group. */
    readonly hub: PubSub.PubSub<HubEvent>;
    readonly bus: LanGroupBus["Service"];
    readonly hostedGroups: () => Effect.Effect<ReadonlyArray<HostedGroup>, LanGroupError>;
    readonly createGroup: (input: {
      readonly name: string;
      readonly ownerName: string;
    }) => Effect.Effect<HostedGroup, LanGroupError>;
    readonly member: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
    ) => Effect.Effect<MemberState | null, LanGroupError>;
    /** Adds a member with a live invite code, or null when the code is not live. */
    readonly joinByInvite: (
      code: string,
      input: {
        readonly name: string;
        readonly client: LanGroupMemberClient;
        readonly offersAi: boolean;
      },
    ) => Effect.Effect<MemberState | null, LanGroupError>;
    /** Revokes the member's credential and tells everyone, the member last. */
    readonly removeMember: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      how: "left" | "removed",
    ) => Effect.Effect<void, LanGroupError>;
    /** Counts the member's open connections; going on or offline publishes the member. */
    readonly connectionOpened: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
    ) => Effect.Effect<void, LanGroupError>;
    readonly connectionClosed: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
    ) => Effect.Effect<void, LanGroupError>;
    readonly setAiPresence: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      offered: boolean,
      status: LanGroupAiStatus,
    ) => Effect.Effect<void, LanGroupError>;
    readonly markRead: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      seq: number,
    ) => Effect.Effect<void, LanGroupError>;
    readonly updateGroup: (
      groupId: LanGroupId,
      patch: {
        readonly name?: string;
        readonly groupAiProject?: {
          readonly id: ProjectId | null;
          readonly label: string | null;
        };
        readonly directCommanders?: ReadonlyArray<LanGroupMemberId>;
        /** Each field given replaces the stored one. */
        readonly groupAi?: GroupAiSettings;
      },
    ) => Effect.Effect<void, LanGroupError>;
    /** The group's invite code; an expired one is replaced first. */
    readonly inviteCode: (groupId: LanGroupId) => Effect.Effect<string, LanGroupError>;
    readonly renewInvite: (groupId: LanGroupId) => Effect.Effect<string, LanGroupError>;
    readonly messageExists: (
      groupId: LanGroupId,
      messageId: LanGroupMessageId,
    ) => Effect.Effect<boolean, LanGroupError>;
    readonly view: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
    ) => Effect.Effect<GroupView, LanGroupError>;
    /** The logged events after `after` that the member receives, or null when the log has a gap. */
    readonly eventsAfter: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      after: number,
    ) => Effect.Effect<
      { readonly lastSeq: number; readonly events: ReadonlyArray<HubEvent> | null },
      LanGroupError
    >;
    readonly unreadCounts: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
    ) => Effect.Effect<{ readonly unread: number; readonly mentions: number }, LanGroupError>;
    /**
     * Stores an upload. A chat file counts against the group's room for chat files and stays the
     * uploader's alone until `bindAttachments`; one left unsent for a day is deleted.
     */
    readonly putAttachment: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      input: {
        readonly name: string;
        readonly mimeType: string;
        readonly data: Uint8Array;
        readonly purpose: AttachmentPurpose;
      },
    ) => Effect.Effect<LanGroupAttachmentId, LanGroupError>;
    /** A file as `reader` may see it: never someone else's chat file no message carries yet. */
    readonly readAttachment: (
      groupId: LanGroupId,
      attachmentId: string,
      reader: LanGroupMemberId,
    ) => Effect.Effect<LanGroupAttachmentData, LanGroupError>;
    /** The sender's own chat files not yet sent, in the order given; fails on any other id. */
    readonly stagedAttachments: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      attachmentIds: ReadonlyArray<LanGroupAttachmentId>,
    ) => Effect.Effect<ReadonlyArray<LanGroupAttachment>, LanGroupError>;
    /** Ties staged chat files to the message, or the task a person made, that carries them. */
    readonly bindAttachments: (
      groupId: LanGroupId,
      carrierId: LanGroupMessageId | LanGroupTaskId,
      attachmentIds: ReadonlyArray<LanGroupAttachmentId>,
    ) => Effect.Effect<void, LanGroupError>;
    readonly findRequest: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      requestId: string,
    ) => Effect.Effect<LanGroupCommandResult | null, LanGroupError>;
    readonly saveRequest: (
      groupId: LanGroupId,
      memberId: LanGroupMemberId,
      requestId: string,
      result: LanGroupCommandResult,
    ) => Effect.Effect<void, LanGroupError>;
  }
>()("t3/lanGroup/host/HostStore/LanGroupHostStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureLanGroupHostSchema.pipe(Effect.orDie);
  const random = yield* SecureRandom.SecureRandom;
  const hub = yield* PubSub.unbounded<HubEvent>();
  // Open group-port connections per `${groupId}/${memberId}`; owners are always online.
  const connections = new Map<string, number>();
  const isOnline = (row: MemberRow) =>
    row.role === "owner" || (connections.get(`${row.group_id}/${row.member_id}`) ?? 0) > 0;

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const newId = random.uuidV4();

  const toMember = (row: MemberRow): LanGroupMember => {
    const online = isOnline(row);
    return {
      id: LanGroupMemberId.make(row.member_id),
      name: row.name,
      role: row.role === "owner" ? "owner" : "member",
      client: row.client === "browser" ? "browser" : "desktop",
      online,
      joinedAt: row.joined_at,
      ai:
        row.client === "desktop" && row.ai_offered === 1
          ? { status: online ? aiStatus(row.ai_status) : "offline" }
          : null,
    };
  };

  const toState = (row: MemberRow): MemberState => ({
    groupId: LanGroupId.make(row.group_id),
    memberId: LanGroupMemberId.make(row.member_id),
    name: row.name,
    role: row.role === "owner" ? "owner" : "member",
    client: row.client === "browser" ? "browser" : "desktop",
    credentialVersion: row.credential_version,
    removed: row.removed_at !== null,
  });

  const toInfo = Effect.fnUntraced(function* (row: GroupRow) {
    return {
      id: LanGroupId.make(row.group_id),
      name: row.name,
      ownerMemberId: LanGroupMemberId.make(row.owner_member_id),
      createdAt: row.created_at,
      groupAi: {
        projectLabel: row.group_ai_project_label,
        directCommanders: yield* decodeMemberIds(row.direct_commanders_json),
        ...(yield* decodeGroupAiSettings(row.group_ai_settings_json)),
      },
    } satisfies LanGroupInfo;
  });

  const toMessage = Effect.fnUntraced(function* (row: MessageRow) {
    const attachments = yield* decodeAttachments(row.attachments_json);
    const mentionSpans = yield* decodeMentionSpans(row.mention_spans_json);
    return {
      id: LanGroupMessageId.make(row.message_id),
      seq: row.seq,
      author: yield* decodeActor(row.author_json),
      text: row.text,
      mentions: yield* decodeMentions(row.mentions_json),
      replyTo: row.reply_to === null ? null : LanGroupMessageId.make(row.reply_to),
      card: row.card_json === null ? null : yield* decodeCard(row.card_json),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(mentionSpans.length === 0 ? {} : { mentionSpans }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    } satisfies LanGroupMessage;
  });

  const readGroup = (groupId: LanGroupId) =>
    sql<GroupRow>`SELECT * FROM lan_group_groups WHERE group_id = ${groupId}`.pipe(
      Effect.map((rows) => rows[0] ?? null),
      storeFailure("read the group"),
    );
  const requireGroup = Effect.fn("LanGroupHostStore.requireGroup")(function* (groupId: LanGroupId) {
    const row = yield* readGroup(groupId);
    if (row === null) return yield* notFound("This machine does not host that group.");
    return row;
  });
  const readMember = (groupId: LanGroupId, memberId: string) =>
    sql<MemberRow>`
      SELECT * FROM lan_group_members WHERE group_id = ${groupId} AND member_id = ${memberId}
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      storeFailure("read the member"),
    );
  const activeMembers = (groupId: LanGroupId) =>
    sql<MemberRow>`
      SELECT * FROM lan_group_members
      WHERE group_id = ${groupId} AND removed_at IS NULL
      ORDER BY joined_at, rowid
    `.pipe(storeFailure("read the members"));

  // Delivery follows the committed log, read outside any transaction: an event whose
  // transaction rolls back, here or in a caller's, never goes out, and each goes out once, in order.
  const delivered = new Map<string, number>();
  for (const row of yield* sql<{ group_id: string; last_seq: number }>`
    SELECT group_id, last_seq FROM lan_group_groups
  `.pipe(Effect.orDie)) {
    delivered.set(row.group_id, row.last_seq);
  }
  const dirty = new Set<string>();
  const wake = yield* Queue.sliding<void>(1);
  const wakeDelivery = (groupId: string) =>
    Effect.suspend(() => {
      dirty.add(groupId);
      return Queue.offer(wake, undefined);
    }).pipe(Effect.asVoid);
  const deliver = Effect.fn("LanGroupHostStore.deliver")(function* (groupId: string) {
    const rows = yield* sql<{ seq: number; to_member_id: string | null; event_json: string }>`
      SELECT seq, to_member_id, event_json FROM lan_group_events
      WHERE group_id = ${groupId} AND seq > ${delivered.get(groupId) ?? 0}
      ORDER BY seq
    `;
    for (const row of rows) {
      yield* PubSub.publish(hub, {
        groupId: LanGroupId.make(groupId),
        seq: row.seq,
        to: row.to_member_id === null ? null : LanGroupMemberId.make(row.to_member_id),
        event: yield* decodeEvent(row.event_json),
      });
      delivered.set(groupId, row.seq);
    }
  });
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(wake);
        const groups = [...dirty];
        dirty.clear();
        for (const groupId of groups) {
          yield* deliver(groupId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("LAN group events could not be delivered", cause),
            ),
          );
        }
      }),
    ),
  );

  /**
   * Appends one event in a transaction, so the sequence and the log stay in order even when
   * callers publish at once. `build` writes whatever the event is about.
   */
  const append = <A>(
    groupId: LanGroupId,
    to: LanGroupMemberId | null,
    build: (
      seq: number,
      now: string,
    ) => Effect.Effect<
      { readonly event: LanGroupEvent; readonly result: A },
      SqlError.SqlError | Schema.SchemaError
    >,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const rows = yield* sql<{ last_seq: number }>`
            UPDATE lan_group_groups SET last_seq = last_seq + 1
            WHERE group_id = ${groupId}
            RETURNING last_seq
          `;
          const seq = rows[0]?.last_seq;
          if (seq === undefined) return null;
          const { event, result } = yield* build(seq, now);
          yield* sql`
            INSERT INTO lan_group_events ${sql.insert({
              group_id: groupId,
              seq,
              to_member_id: to,
              event_json: yield* encodeEvent(event),
              created_at: now,
            })}
          `;
          if (seq % 100 === 0) {
            yield* sql`
              DELETE FROM lan_group_events
              WHERE group_id = ${groupId} AND seq <= ${seq - EVENT_LOG_KEEP}
            `;
          }
          return { seq, result };
        }),
      )
      .pipe(
        Effect.ensuring(wakeDelivery(groupId)),
        storeFailure("save the group change"),
        Effect.filterOrFail(Predicate.isNotNull, () =>
          notFound("This machine does not host that group."),
        ),
      );

  const publish: LanGroupBus["Service"]["publish"] = Effect.fn("LanGroupBus.publish")(
    function* (groupId, event, options) {
      const { seq } = yield* append(groupId, options?.to ?? null, () =>
        Effect.succeed({ event, result: undefined }),
      );
      return seq;
    },
  );

  const publishMember = Effect.fn("LanGroupHostStore.publishMember")(function* (
    groupId: LanGroupId,
    memberId: string,
  ) {
    const row = yield* readMember(groupId, memberId);
    if (row === null || row.removed_at !== null) return;
    yield* publish(groupId, { type: "member.upserted", member: toMember(row) });
  });

  const postMessage: LanGroupBus["Service"]["postMessage"] = Effect.fn("LanGroupBus.postMessage")(
    function* (groupId, input: LanGroupPostMessageInput) {
      const messageId = LanGroupMessageId.make(yield* newId);
      const { result } = yield* append(groupId, null, (seq, now) =>
        Effect.gen(function* () {
          const attachments = input.attachments ?? [];
          const mentionSpans = input.mentionSpans ?? [];
          const message: LanGroupMessage = {
            id: messageId,
            seq,
            author: input.author,
            text: input.text.slice(0, LAN_GROUP_MESSAGE_MAX_LENGTH),
            mentions: input.mentions ?? [],
            replyTo: input.replyTo ?? null,
            card: input.card ?? null,
            ...(attachments.length === 0 ? {} : { attachments }),
            ...(mentionSpans.length === 0 ? {} : { mentionSpans }),
            createdAt: now,
            updatedAt: now,
          };
          yield* sql`
            INSERT INTO lan_group_messages ${sql.insert({
              group_id: groupId,
              message_id: messageId,
              seq,
              author_json: yield* encodeActor(message.author),
              author_member_id: message.author.type === "member" ? message.author.memberId : null,
              text: message.text,
              mentions_json: yield* encodeMentions(message.mentions),
              reply_to: message.replyTo,
              card_json: message.card === null ? null : yield* encodeCard(message.card),
              card_key: message.card === null ? null : cardKey(message.card),
              attachments_json: yield* encodeAttachments(attachments),
              mention_spans_json: yield* encodeMentionSpans(mentionSpans),
              created_at: now,
              updated_at: now,
            })}
          `;
          return { event: { type: "message.upserted" as const, message }, result: message };
        }),
      );
      return result;
    },
  );

  const stagedCutoff = DateTime.now.pipe(
    Effect.map((now) =>
      DateTime.formatIso(DateTime.subtract(now, { milliseconds: STAGED_ATTACHMENT_KEEP_MS })),
    ),
  );
  const dropExpiredStaged = Effect.gen(function* () {
    yield* sql`
      DELETE FROM lan_group_attachments
      WHERE purpose = 'message' AND message_id IS NULL AND created_at < ${yield* stagedCutoff}
    `;
  });
  yield* dropExpiredStaged.pipe(Effect.ignore);

  const toAttachment = (row: AttachmentRow): LanGroupAttachment => ({
    id: LanGroupAttachmentId.make(row.attachment_id),
    name: row.name,
    mimeType: row.mime_type,
    bytes: row.bytes,
  });
  const attachmentRow = (groupId: LanGroupId, attachmentId: string) =>
    sql<AttachmentRow>`
      SELECT * FROM lan_group_attachments
      WHERE group_id = ${groupId} AND attachment_id = ${attachmentId}
    `.pipe(
      Effect.map((rows) => rows[0] ?? null),
      storeFailure("read the attachment"),
    );

  /** A file; with a `reader`, only as that member may see it. */
  const readFile = Effect.fn("LanGroupHostStore.readFile")(function* (
    groupId: LanGroupId,
    attachmentId: string,
    reader: LanGroupMemberId | null,
  ) {
    const row = yield* attachmentRow(groupId, attachmentId);
    const othersStaged =
      row !== null &&
      reader !== null &&
      row.purpose === "message" &&
      row.message_id === null &&
      row.uploaded_by !== reader;
    if (row === null || othersStaged) return yield* notFound("No such attachment.");
    return { attachment: toAttachment(row), data: new Uint8Array(row.data) };
  });

  const bus = LanGroupBus.of({
    isHosted: Effect.fn("LanGroupBus.isHosted")(function* (groupId) {
      return (yield* readGroup(groupId).pipe(Effect.orElseSucceed(() => null))) !== null;
    }),
    getGroup: Effect.fn("LanGroupBus.getGroup")(function* (groupId) {
      return yield* toInfo(yield* requireGroup(groupId)).pipe(storeFailure("read the group"));
    }),
    getGroupAiProjectId: Effect.fn("LanGroupBus.getGroupAiProjectId")(function* (groupId) {
      const row = yield* requireGroup(groupId);
      return row.group_ai_project_id === null ? null : ProjectId.make(row.group_ai_project_id);
    }),
    listMembers: Effect.fn("LanGroupBus.listMembers")(function* (groupId) {
      yield* requireGroup(groupId);
      return (yield* activeMembers(groupId)).map(toMember);
    }),
    ownerMemberId: Effect.fn("LanGroupBus.ownerMemberId")(function* (groupId) {
      return LanGroupMemberId.make((yield* requireGroup(groupId)).owner_member_id);
    }),
    publish,
    postMessage,
    findMessageByCard: Effect.fn("LanGroupBus.findMessageByCard")(function* (groupId, card) {
      const rows = yield* sql<MessageRow>`
        SELECT * FROM lan_group_messages
        WHERE group_id = ${groupId} AND card_key = ${cardKey(card)}
        ORDER BY seq DESC LIMIT 1
      `.pipe(storeFailure("read the messages"));
      const row = rows[0];
      return row === undefined ? null : yield* toMessage(row).pipe(storeFailure("read a message"));
    }),
    getMessage: Effect.fn("LanGroupBus.getMessage")(function* (groupId, messageId) {
      const rows = yield* sql<MessageRow>`
        SELECT * FROM lan_group_messages
        WHERE group_id = ${groupId} AND message_id = ${messageId}
      `.pipe(storeFailure("read the messages"));
      const row = rows[0];
      return row === undefined ? null : yield* toMessage(row).pipe(storeFailure("read a message"));
    }),
    readMessages: Effect.fn("LanGroupBus.readMessages")(function* (groupId, uptoSeq) {
      const rows = yield* sql<MessageRow>`
        SELECT * FROM lan_group_messages
        WHERE group_id = ${groupId} AND seq <= ${uptoSeq}
        ORDER BY seq ASC
      `.pipe(storeFailure("read the messages"));
      return yield* Effect.forEach(rows, (row) =>
        toMessage(row).pipe(storeFailure("read a message")),
      );
    }),
    readAttachment: Effect.fn("LanGroupBus.readAttachment")(function* (groupId, attachmentId) {
      return yield* readFile(groupId, attachmentId, null);
    }),
  });

  const newInviteCode = random
    .randomBytes(INVITE_CODE_BYTES)
    .pipe(Effect.map((bytes) => Base64Url.encode(bytes)));

  const renewInvite = Effect.fn("LanGroupHostStore.renewInvite")(function* (groupId: LanGroupId) {
    yield* requireGroup(groupId);
    const code = yield* newInviteCode;
    const now = yield* DateTime.now;
    yield* sql`
      INSERT INTO lan_group_invites ${sql.insert({
        group_id: groupId,
        code,
        created_at: DateTime.formatIso(now),
        expires_at: DateTime.formatIso(DateTime.add(now, { milliseconds: INVITE_TTL_MS })),
      })}
      ON CONFLICT (group_id) DO UPDATE SET
        code = excluded.code, created_at = excluded.created_at, expires_at = excluded.expires_at
    `.pipe(storeFailure("save the invite"));
    return code;
  });

  const liveInvite = Effect.fn("LanGroupHostStore.liveInvite")(function* (
    where: { readonly groupId: LanGroupId } | { readonly code: string },
  ) {
    const now = yield* nowIso;
    const rows =
      "code" in where
        ? yield* sql<{ group_id: string; code: string }>`
              SELECT group_id, code FROM lan_group_invites
              WHERE code = ${where.code} AND expires_at > ${now}
            `
        : yield* sql<{ group_id: string; code: string }>`
              SELECT group_id, code FROM lan_group_invites
              WHERE group_id = ${where.groupId} AND expires_at > ${now}
            `;
    return rows[0] ?? null;
  }, storeFailure("read the invite"));

  const createGroup = Effect.fn("LanGroupHostStore.createGroup")(function* (input: {
    readonly name: string;
    readonly ownerName: string;
  }) {
    const groupId = LanGroupId.make(yield* newId);
    const ownerMemberId = LanGroupMemberId.make(yield* newId);
    const now = yield* nowIso;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO lan_group_groups ${sql.insert({
              group_id: groupId,
              name: input.name,
              owner_member_id: ownerMemberId,
              direct_commanders_json: "[]",
              last_seq: 0,
              created_at: now,
            })}
          `;
          yield* sql`
            INSERT INTO lan_group_members ${sql.insert({
              group_id: groupId,
              member_id: ownerMemberId,
              name: input.ownerName,
              role: "owner",
              client: "desktop",
              joined_at: now,
            })}
          `;
        }),
      )
      .pipe(storeFailure("create the group"));
    yield* renewInvite(groupId);
    return { groupId, name: input.name, ownerMemberId };
  });

  const removeMember = Effect.fn("LanGroupHostStore.removeMember")(function* (
    groupId: LanGroupId,
    memberId: LanGroupMemberId,
    how: "left" | "removed",
  ) {
    const row = yield* readMember(groupId, memberId);
    if (row === null || row.removed_at !== null) return yield* notFound("No such member.");
    const now = yield* nowIso;
    yield* sql`
      UPDATE lan_group_members
      SET removed_at = ${now}, credential_version = credential_version + 1
      WHERE group_id = ${groupId} AND member_id = ${memberId}
    `.pipe(storeFailure("remove the member"));
    yield* publish(groupId, { type: "member.removed", memberId });
    yield* postMessage(groupId, {
      author: { type: "system" },
      text: `${row.name} ${memberText[how]}`,
      card: { type: "member-event", event: how, memberId },
    });
    yield* publish(groupId, { type: "you.removed" }, { to: memberId });
  });

  const changeConnections = Effect.fn("LanGroupHostStore.changeConnections")(function* (
    groupId: LanGroupId,
    memberId: LanGroupMemberId,
    delta: 1 | -1,
  ) {
    const key = `${groupId}/${memberId}`;
    const before = connections.get(key) ?? 0;
    const after = Math.max(0, before + delta);
    if (after === 0) connections.delete(key);
    else connections.set(key, after);
    if ((before === 0) !== (after === 0)) yield* publishMember(groupId, memberId);
  });

  const eventsAfter = Effect.fn("LanGroupHostStore.eventsAfter")(function* (
    groupId: LanGroupId,
    memberId: LanGroupMemberId,
    after: number,
  ) {
    // One transaction, so the boundary, the oldest kept event and the replay cannot drift.
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const lastSeq = (yield* requireGroup(groupId)).last_seq;
          if (after > lastSeq) return { lastSeq, events: null };
          if (after === lastSeq) return { lastSeq, events: [] };
          const oldest = yield* sql<{ seq: number | null }>`
            SELECT MIN(seq) AS seq FROM lan_group_events WHERE group_id = ${groupId}
          `;
          const oldestSeq = oldest[0]?.seq ?? null;
          if (oldestSeq === null || oldestSeq > after + 1) return { lastSeq, events: null };
          const rows = yield* sql<{ seq: number; to_member_id: string | null; event_json: string }>`
            SELECT seq, to_member_id, event_json FROM lan_group_events
            WHERE group_id = ${groupId} AND seq > ${after} AND seq <= ${lastSeq}
              AND (to_member_id IS NULL OR to_member_id = ${memberId})
            ORDER BY seq
          `;
          const events = yield* Effect.forEach(rows, (row) =>
            decodeEvent(row.event_json).pipe(
              Effect.map((event): HubEvent => ({
                groupId,
                seq: row.seq,
                to: row.to_member_id === null ? null : LanGroupMemberId.make(row.to_member_id),
                event,
              })),
            ),
          );
          return { lastSeq, events };
        }),
      )
      .pipe(transactionFailure("read the group log"));
  });

  const view = Effect.fn("LanGroupHostStore.view")(function* (
    groupId: LanGroupId,
    memberId: LanGroupMemberId,
  ) {
    // The sequence first: whatever the reads below add after it comes again as events.
    const group = yield* requireGroup(groupId);
    const me = yield* readMember(groupId, memberId);
    if (me === null || me.removed_at !== null) return yield* notFound("No such member.");
    const members = (yield* activeMembers(groupId)).map(toMember);
    const rows = yield* sql<MessageRow>`
      SELECT * FROM (
        SELECT * FROM lan_group_messages WHERE group_id = ${groupId}
        ORDER BY seq DESC LIMIT ${LAN_GROUP_SNAPSHOT_MESSAGE_LIMIT}
      ) ORDER BY seq
    `.pipe(storeFailure("read the messages"));
    const messages = yield* Effect.forEach(rows, toMessage).pipe(storeFailure("read the messages"));
    const info = yield* toInfo(group).pipe(storeFailure("read the group"));
    return { group: info, members, messages, lastSeq: group.last_seq, readSeq: me.read_seq };
  });

  return LanGroupHostStore.of({
    hub,
    bus,
    hostedGroups: Effect.fn("LanGroupHostStore.hostedGroups")(function* () {
      const rows = yield* sql<GroupRow>`
        SELECT * FROM lan_group_groups ORDER BY created_at, rowid
      `.pipe(storeFailure("read the groups"));
      return rows.map((row) => ({
        groupId: LanGroupId.make(row.group_id),
        name: row.name,
        ownerMemberId: LanGroupMemberId.make(row.owner_member_id),
      }));
    }),
    createGroup,
    member: Effect.fn("LanGroupHostStore.member")(function* (groupId, memberId) {
      const row = yield* readMember(groupId, memberId);
      return row === null ? null : toState(row);
    }),
    joinByInvite: Effect.fn("LanGroupHostStore.joinByInvite")(function* (code, input) {
      const memberId = LanGroupMemberId.make(yield* newId);
      // The code is checked in the transaction that adds the member, so a renewal or expiry
      // that lands first refuses it.
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const live = yield* liveInvite({ code });
            if (live === null) return null;
            const groupId = LanGroupId.make(live.group_id);
            yield* sql`
              INSERT INTO lan_group_members ${sql.insert({
                group_id: groupId,
                member_id: memberId,
                name: input.name,
                role: "member",
                client: input.client,
                ai_offered: input.client === "desktop" && input.offersAi ? 1 : 0,
                joined_at: yield* nowIso,
              })}
            `;
            yield* publishMember(groupId, memberId);
            const joined = yield* postMessage(groupId, {
              author: { type: "system" },
              text: `${input.name} ${memberText.joined}`,
              card: { type: "member-event", event: "joined", memberId },
            });
            // A new member starts with the history before it, and its own join, already read.
            yield* sql`
              UPDATE lan_group_members SET read_seq = ${joined.seq}
              WHERE group_id = ${groupId} AND member_id = ${memberId}
            `;
            return {
              groupId,
              memberId,
              name: input.name,
              role: "member",
              client: input.client,
              credentialVersion: 1,
              removed: false,
            } satisfies MemberState;
          }),
        )
        .pipe(transactionFailure("add the member"));
    }),
    removeMember,
    connectionOpened: Effect.fn("LanGroupHostStore.connectionOpened")(
      function* (groupId, memberId) {
        yield* changeConnections(groupId, memberId, 1);
      },
    ),
    connectionClosed: Effect.fn("LanGroupHostStore.connectionClosed")(
      function* (groupId, memberId) {
        yield* changeConnections(groupId, memberId, -1);
      },
    ),
    setAiPresence: Effect.fn("LanGroupHostStore.setAiPresence")(
      function* (groupId, memberId, offered, status) {
        yield* sql`
          UPDATE lan_group_members SET ai_offered = ${offered ? 1 : 0}, ai_status = ${status}
          WHERE group_id = ${groupId} AND member_id = ${memberId}
        `.pipe(storeFailure("save the AI status"));
        yield* publishMember(groupId, memberId);
      },
    ),
    markRead: Effect.fn("LanGroupHostStore.markRead")(function* (groupId, memberId, seq) {
      const group = yield* requireGroup(groupId);
      const rows = yield* sql<{ read_seq: number }>`
        UPDATE lan_group_members SET read_seq = MAX(read_seq, ${Math.min(seq, group.last_seq)})
        WHERE group_id = ${groupId} AND member_id = ${memberId}
        RETURNING read_seq
      `.pipe(storeFailure("save the read position"));
      const readSeq = rows[0]?.read_seq;
      if (readSeq === undefined) return yield* notFound("No such member.");
      yield* publish(groupId, { type: "read.updated", readSeq }, { to: memberId });
    }),
    updateGroup: Effect.fn("LanGroupHostStore.updateGroup")(function* (groupId, patch) {
      const row = yield* requireGroup(groupId);
      const directCommanders =
        patch.directCommanders === undefined
          ? row.direct_commanders_json
          : yield* encodeMemberIds(patch.directCommanders).pipe(storeFailure("save the group"));
      const groupAiSettings =
        patch.groupAi === undefined
          ? row.group_ai_settings_json
          : yield* decodeGroupAiSettings(row.group_ai_settings_json).pipe(
              Effect.flatMap((stored) => encodeGroupAiSettings({ ...stored, ...patch.groupAi })),
              storeFailure("save the group"),
            );
      yield* sql`
        UPDATE lan_group_groups SET
          name = ${patch.name ?? row.name},
          group_ai_project_id = ${patch.groupAiProject === undefined ? row.group_ai_project_id : patch.groupAiProject.id},
          group_ai_project_label = ${patch.groupAiProject === undefined ? row.group_ai_project_label : patch.groupAiProject.label},
          direct_commanders_json = ${directCommanders},
          group_ai_settings_json = ${groupAiSettings}
        WHERE group_id = ${groupId}
      `.pipe(storeFailure("save the group"));
      const group = yield* toInfo(yield* requireGroup(groupId)).pipe(
        storeFailure("read the group"),
      );
      yield* publish(groupId, { type: "group.updated", group });
    }),
    inviteCode: Effect.fn("LanGroupHostStore.inviteCode")(function* (groupId) {
      const live = yield* liveInvite({ groupId });
      return live === null ? yield* renewInvite(groupId) : live.code;
    }),
    renewInvite,
    messageExists: Effect.fn("LanGroupHostStore.messageExists")(function* (groupId, messageId) {
      const rows = yield* sql<{ found: number }>`
        SELECT 1 AS found FROM lan_group_messages
        WHERE group_id = ${groupId} AND message_id = ${messageId}
      `.pipe(storeFailure("read the messages"));
      return rows.length > 0;
    }),
    view,
    eventsAfter,
    unreadCounts: Effect.fn("LanGroupHostStore.unreadCounts")(function* (groupId, memberId) {
      const rows = yield* sql<{ unread: number; mentions: number }>`
        SELECT COUNT(*) AS unread,
          COALESCE(SUM(EXISTS (
            SELECT 1 FROM json_each(messages.mentions_json) AS mention
            WHERE json_extract(mention.value, '$.type') = 'member'
              AND json_extract(mention.value, '$.memberId') = ${memberId}
          )), 0) AS mentions
        FROM lan_group_messages AS messages
        JOIN lan_group_members AS me
          ON me.group_id = messages.group_id AND me.member_id = ${memberId}
        WHERE messages.group_id = ${groupId} AND messages.seq > me.read_seq
          AND (messages.author_member_id IS NULL OR messages.author_member_id <> ${memberId})
      `.pipe(storeFailure("count unread messages"));
      return { unread: rows[0]?.unread ?? 0, mentions: rows[0]?.mentions ?? 0 };
    }),
    putAttachment: Effect.fn("LanGroupHostStore.putAttachment")(
      function* (groupId, memberId, input) {
        const attachmentId = LanGroupAttachmentId.make(yield* newId);
        if (input.purpose === "message") {
          yield* dropExpiredStaged.pipe(storeFailure("clear old files"));
          const used = yield* sql<{ total: number | null }>`
            SELECT SUM(bytes) AS total FROM lan_group_attachments
            WHERE group_id = ${groupId} AND purpose = 'message'
          `.pipe(storeFailure("read the group's files"));
          if (
            (used[0]?.total ?? 0) + input.data.byteLength >
            LAN_GROUP_ATTACHMENTS_TOTAL_MAX_BYTES
          ) {
            return yield* invalid(
              `This group has no room for more files: all its files together may take up ${LAN_GROUP_ATTACHMENTS_TOTAL_MAX_BYTES / MIB} MiB.`,
            );
          }
        }
        yield* sql`
          INSERT INTO lan_group_attachments ${sql.insert({
            group_id: groupId,
            attachment_id: attachmentId,
            name: input.name,
            mime_type: input.mimeType,
            bytes: input.data.byteLength,
            data: input.data,
            uploaded_by: memberId,
            purpose: input.purpose,
            created_at: yield* nowIso,
          })}
        `.pipe(storeFailure("save the attachment"));
        return attachmentId;
      },
    ),
    readAttachment: readFile,
    stagedAttachments: Effect.fn("LanGroupHostStore.stagedAttachments")(
      function* (groupId, memberId, attachmentIds) {
        const cutoff = yield* stagedCutoff;
        return yield* Effect.forEach(attachmentIds, (attachmentId) =>
          Effect.gen(function* () {
            const row = yield* attachmentRow(groupId, attachmentId);
            if (
              row === null ||
              row.purpose !== "message" ||
              row.uploaded_by !== memberId ||
              row.message_id !== null ||
              row.created_at < cutoff
            ) {
              return yield* invalid(
                "A file is not one you attached here and have not sent yet. Attach it again.",
              );
            }
            return toAttachment(row);
          }),
        );
      },
    ),
    bindAttachments: Effect.fn("LanGroupHostStore.bindAttachments")(
      function* (groupId, carrierId, attachmentIds) {
        for (const attachmentId of attachmentIds) {
          yield* sql`
            UPDATE lan_group_attachments SET message_id = ${carrierId}
            WHERE group_id = ${groupId} AND attachment_id = ${attachmentId}
              AND message_id IS NULL
          `.pipe(storeFailure("save the message's files"));
        }
      },
    ),
    findRequest: Effect.fn("LanGroupHostStore.findRequest")(function* (
      groupId,
      memberId,
      requestId,
    ) {
      const rows = yield* sql<{ result_json: string }>`
          SELECT result_json FROM lan_group_requests
          WHERE group_id = ${groupId} AND member_id = ${memberId} AND request_id = ${requestId}
        `;
      return rows[0] === undefined ? null : yield* decodeResult(rows[0].result_json);
    }, storeFailure("read the request")),
    saveRequest: Effect.fn("LanGroupHostStore.saveRequest")(function* (
      groupId,
      memberId,
      requestId,
      result,
    ) {
      const now = yield* DateTime.now;
      yield* sql`
          INSERT OR IGNORE INTO lan_group_requests ${sql.insert({
            group_id: groupId,
            member_id: memberId,
            request_id: requestId,
            result_json: yield* encodeResult(result),
            created_at: DateTime.formatIso(now),
          })}
        `;
      yield* sql`
          DELETE FROM lan_group_requests
          WHERE created_at < ${DateTime.formatIso(DateTime.subtract(now, { milliseconds: REQUEST_KEEP_MS }))}
        `;
    }, storeFailure("save the request")),
  });
});

export const layer = Layer.effect(LanGroupHostStore, make);
