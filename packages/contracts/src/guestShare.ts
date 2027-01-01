import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { ModelSelection } from "./modelSelection.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import {
  GuestMessageId,
  GuestShareId,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

export const GUEST_NAME_MAX_LENGTH = 40;
export const GUEST_PENDING_MESSAGE_LIMIT = 3;
/** Resolved messages kept so the guest can see what happened to what they sent. */
export const GUEST_RESOLVED_MESSAGE_LIMIT = 20;
/** File count and total size for approval and trusted messages. */
export const GUEST_MESSAGE_MAX_ATTACHMENTS = 4;
export const GUEST_MESSAGE_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const GUEST_FULL_MESSAGE_MAX_TOTAL_ATTACHMENT_BYTES = 256 * 1024 * 1024;
/** Total size of the files in a share's waiting messages, so a guest cannot fill the disk. */
export const GUEST_PENDING_ATTACHMENT_BYTES_LIMIT = 20 * 1024 * 1024;

export const ThreadGuestMessageStatus = Schema.Literals(["pending", "sent", "dismissed"]);
export type ThreadGuestMessageStatus = typeof ThreadGuestMessageStatus.Type;

export const ThreadGuestMessage = Schema.Struct({
  id: GuestMessageId,
  text: Schema.String,
  status: ThreadGuestMessageStatus,
  submittedAt: IsoDateTime,
  /** The thread's attachments, deleted if the message is dismissed. Absent on older messages. */
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
});
export type ThreadGuestMessage = typeof ThreadGuestMessage.Type;

export const GuestSharePermission = Schema.Literals(["view", "approval", "trusted", "full"]);
export type GuestSharePermission = typeof GuestSharePermission.Type;

// Older clients require a non-null ISO timestamp for `expiresAt` and fail the whole thread, so
// non-expiring shares encode a sentinel timestamp paired with `noExpiry: true`.
const LEGACY_NO_EXPIRY_ISO = "9999-12-31T23:59:59.000Z";

const threadGuestShareFields = {
  /** Older links always require approval. */
  permission: Schema.optional(GuestSharePermission),
  id: GuestShareId,
  /** The T3 Connect tunnel hostname the link points at. Guest routes require it to still serve. */
  host: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  expiresAt: Schema.NullOr(IsoDateTime),
  /** Set once, when the guest redeems the link. */
  guestName: Schema.NullOr(TrimmedNonEmptyString),
  messages: Schema.Array(ThreadGuestMessage),
};

export const ThreadGuestShare = Schema.Struct({
  ...threadGuestShareFields,
  noExpiry: Schema.optionalKey(Schema.Literal(true)),
}).pipe(
  Schema.decodeTo(
    Schema.toType(Schema.Struct(threadGuestShareFields)),
    SchemaTransformation.transform({
      decode: ({ noExpiry, ...share }) => ({
        ...share,
        expiresAt: noExpiry === true ? null : share.expiresAt,
      }),
      encode: (share) =>
        share.expiresAt === null
          ? { ...share, expiresAt: LEGACY_NO_EXPIRY_ISO, noExpiry: true as const }
          : share,
    }),
  ),
);
export type ThreadGuestShare = typeof ThreadGuestShare.Type;

export const guestSharePermission = (share: {
  readonly permission?: GuestSharePermission | undefined;
}): GuestSharePermission => share.permission ?? "approval";

export const isGuestShareExpired = (
  share: Pick<ThreadGuestShare, "expiresAt">,
  nowMs: number,
): boolean => share.expiresAt !== null && nowMs >= Date.parse(share.expiresAt);

export const formatGuestAttributedMessage = (
  permission: "approval" | "trusted",
  guestName: string,
  text: string,
): string =>
  permission === "trusted"
    ? `Message from guest ${guestName}:\n\n${text}`
    : `Message from guest ${guestName}, sent by the owner:\n\n${text}`;

export const pendingGuestMessageCount = (share: ThreadGuestShare | null | undefined): number =>
  share?.messages.filter((message) => message.status === "pending").length ?? 0;

export const GuestShareCreateInput = Schema.Struct({
  threadId: ThreadId,
  permission: Schema.optional(GuestSharePermission),
});
export type GuestShareCreateInput = typeof GuestShareCreateInput.Type;

export const GuestShareCreateResult = Schema.Struct({
  url: TrimmedNonEmptyString,
  share: ThreadGuestShare,
});
export type GuestShareCreateResult = typeof GuestShareCreateResult.Type;

/** Threads with a link that has not expired on the host's clock, used or not. */
export const GuestShareListResult = Schema.Struct({
  shares: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      shareId: GuestShareId,
      title: Schema.String,
      guestName: threadGuestShareFields.guestName,
      /** Absent on older servers and non-expiring shares. */
      expiresAt: Schema.optionalKey(IsoDateTime),
    }),
  ),
});
export type GuestShareListResult = typeof GuestShareListResult.Type;

const GUEST_SHARE_CREATE_MESSAGES = {
  disabled: "Guest links are off. Turn them on in Settings > Labs.",
  connect_unavailable: "Guest links need a running T3 Connect tunnel.",
  thread_unavailable: "This thread cannot be shared.",
  read_failed: "Failed to read the shared thread.",
  changed: "The guest link changed while it was being created.",
} as const;

export class GuestShareCreateError extends Schema.TaggedError<GuestShareCreateError>()(
  "GuestShareCreateError",
  {
    reason: Schema.Literals([
      "disabled",
      "connect_unavailable",
      "thread_unavailable",
      "read_failed",
      "changed",
    ]),
  },
) {
  override get message(): string {
    return GUEST_SHARE_CREATE_MESSAGES[this.reason];
  }
}

// The name lands in the agent's attribution line, so it must stay one plain line, and the owner
// reads it, so direction overrides cannot make it look like another name.
const NAME_BREAKING_CHARACTER = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

export const GuestRedeemRequest = Schema.Struct({
  credential: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(GUEST_NAME_MAX_LENGTH),
    Schema.makeFilter((name) => !NAME_BREAKING_CHARACTER.test(name), {
      description: "a single line of text",
    }),
  ),
});
export type GuestRedeemRequest = typeof GuestRedeemRequest.Type;

/**
 * The fields of a guest message. The page posts them as multipart form data, with each file as a
 * `file` part; text can be empty when files are attached.
 */
export const GuestSubmitRequest = Schema.Struct({
  /** The share the page shows, so a message from a page for a replaced link is refused instead
      of reaching the new one. */
  shareId: GuestShareId,
  text: TrimmedString,
  dispatchMode: Schema.optional(Schema.Literals(["start_immediately", "queue_after_active"])),
  deliveryIntent: Schema.optional(Schema.Literals(["auto", "steer", "restart"])),
  explicitQueue: Schema.optional(Schema.Literal(true)),
  modelSelection: Schema.optional(ModelSelection),
});
export type GuestSubmitRequest = typeof GuestSubmitRequest.Type;

/** Only the names needed for completion. Skill files and provider metadata stay on the host. */
export const GuestSkills = Schema.Array(
  Schema.Struct({
    name: TrimmedNonEmptyString,
    displayName: Schema.optional(TrimmedNonEmptyString),
  }),
);
export type GuestSkills = typeof GuestSkills.Type;

export const GUEST_ROUTE_PREFIX = "/api/guest";
export const GUEST_ACTION_ROUTE = `${GUEST_ROUTE_PREFIX}/action`;
export const GUEST_SKILLS_ROUTE = `${GUEST_ROUTE_PREFIX}/skills`;
/** The guest page and guest routes name the share they mean with this query parameter. */
export const GUEST_SHARE_PARAM = "share";

/**
 * One session cookie per share, so a guest keeps every link they joined on a host, and a page
 * for one share never acts with another share's session.
 */
export const guestSessionCookieName = (shareId: string) => `t3_guest_${shareId}`;
/** Serves one HTML render in the shared thread: `?share=<share id>&item=<turn item id>`. */
export const GUEST_RENDER_ROUTE = `${GUEST_ROUTE_PREFIX}/render`;
/** One item of the shared thread, as an expanded row loads it: `?share=<share id>&item=<id>`. */
export const GUEST_ITEM_ROUTE = `${GUEST_ROUTE_PREFIX}/item`;
/**
 * Older turns of the shared thread, as the owner's "Load earlier turns" pages them:
 * `?share=<share id>&cursor=<history cursor>`.
 */
export const GUEST_HISTORY_ROUTE = `${GUEST_ROUTE_PREFIX}/history`;
/** Server-sent output frames of one command in the shared thread: `?share=<share id>&item=<id>`. */
export const GUEST_COMMAND_OUTPUT_ROUTE = `${GUEST_ROUTE_PREFIX}/command-output`;
/**
 * A file in the shared thread or a guest's waiting message: `?share=<share id>&id=<attachment id>`.
 * Images load inline; other files download.
 */
export const GUEST_ATTACHMENT_ROUTE = `${GUEST_ROUTE_PREFIX}/attachment`;
/**
 * An image file on the host that an agent message in the shared thread embeds:
 * `?share=<share id>&path=<absolute path>`.
 */
export const GUEST_MEDIA_ROUTE = `${GUEST_ROUTE_PREFIX}/media`;
