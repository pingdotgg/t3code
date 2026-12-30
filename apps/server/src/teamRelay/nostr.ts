/**
 * Nostr pieces Team Relay chat needs, with no I/O: NIP-01 events, NIP-44 v2 encryption, NIP-59
 * gift wraps (NIP-17 DMs), and the shared-thread rules. The thread rules mirror team-relay's
 * `packages/contracts/src/threadShare.ts` and `threadGrant.ts`; keep them in step with it.
 */
import { chacha20 } from "@noble/ciphers/chacha.js";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1";
import { expand, extract } from "@noble/hashes/hkdf";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, concatBytes, randomBytes } from "@noble/hashes/utils";
import * as Schema from "effect/Schema";
import { BotWriteWindowChoice } from "@t3tools/contracts/bots";
import {
  TeamRelayReadCursor,
  type TeamRelayChannelRole,
  type TeamRelayChatSearchInput,
  type TeamRelayThreadAction,
} from "@t3tools/contracts/teamRelayChat";
import { type TeamRelayThreadShareLevel } from "@t3tools/contracts/teamRelay";

export interface NostrEvent {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly kind: number;
  readonly tags: ReadonlyArray<ReadonlyArray<string>>;
  readonly content: string;
  readonly sig: string;
}

export type NostrDraft = Pick<NostrEvent, "kind" | "tags" | "content" | "created_at">;

export const KIND = {
  profile: 0,
  deletion: 5,
  reaction: 7,
  chat: 9,
  seal: 13,
  privateDm: 14,
  giftWrap: 1059,
  threadAction: 4010,
  threadActivity: 4011,
  groupPutUser: 9000,
  groupRemoveUser: 9001,
  groupEditMetadata: 9002,
  groupCreate: 9007,
  /** NIP-29 delete-group; the relay archives instead of deleting. */
  groupArchive: 9008,
  groupJoin: 9021,
  groupLeave: 9022,
  clientAuth: 22242,
  blossomAuth: 24242,
  httpAuth: 27235,
  messageEdit: 31010,
  threadGrant: 31012,
  groupMetadata: 39000,
  groupAdmins: 39001,
  groupMembers: 39002,
  /** NIP-78 app data: a person's own replaceable state, such as read cursors. */
  appData: 30078,
  /**
   * A channel's pinned messages, replaceable per channel. Not 39003, which the relay signs for
   * group roles. The relay doesn't accept it yet.
   */
  groupPins: 39010,
  /** Ephemeral presence heartbeat (docs/operations/messaging-presence-and-receipts.md). */
  presence: 20315,
  /** Ephemeral: typing in one channel. */
  typing: 20316,
  /** Ephemeral: huddle signaling in one channel (join, ring, WebRTC offers). */
  huddleSignal: 20010,
  /** A person's read position in one channel, replaceable per channel (`d` = group id). */
  readReceipt: 31013,
  /** An org-wide custom emoji, replaceable per shortcode (`d`). */
  orgEmoji: 31014,
  /**
   * NIP-38 user status (`d` = "general"): a person's custom status, replaced on every change and
   * cleared by empty content. Emoji and Do Not Disturb ride in fork tags.
   */
  userStatus: 30315,
} as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

export const publicKeyOf = (secretKey: Uint8Array) => bytesToHex(schnorr.getPublicKey(secretKey));

export const computeEventId = (event: Omit<NostrEvent, "id" | "sig">) =>
  bytesToHex(
    sha256(
      encoder.encode(
        JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]),
      ),
    ),
  );

export const signEvent = (secretKey: Uint8Array, draft: NostrDraft): NostrEvent => {
  const unsigned = { ...draft, pubkey: publicKeyOf(secretKey) };
  const id = computeEventId(unsigned);
  return { ...unsigned, id, sig: bytesToHex(schnorr.sign(id, secretKey)) };
};

/** The id matches the content and the signature is the pubkey's (BIP-340). */
export const hasValidSignature = (event: NostrEvent): boolean => {
  if (!HEX64.test(event.id) || !HEX64.test(event.pubkey) || !HEX128.test(event.sig)) return false;
  if (computeEventId(event) !== event.id) return false;
  try {
    return schnorr.verify(event.sig, event.id, event.pubkey);
  } catch {
    return false;
  }
};

export const tagValue = (event: Pick<NostrEvent, "tags">, name: string) =>
  event.tags.find((tag) => tag[0] === name)?.[1];

export const tagValues = (event: Pick<NostrEvent, "tags">, name: string) =>
  event.tags.flatMap((tag) => (tag[0] === name && tag[1] !== undefined ? [tag[1]] : []));

const countTags = (event: Pick<NostrEvent, "tags">, name: string) =>
  event.tags.filter((tag) => tag[0] === name).length;

/** Decodes an unknown value as a NostrEvent's shape (not its signature). */
export const asNostrEvent = (value: unknown): NostrEvent | null => {
  if (typeof value !== "object" || value === null) return null;
  const e = value as Record<string, unknown>;
  if (
    typeof e.id !== "string" ||
    typeof e.pubkey !== "string" ||
    typeof e.created_at !== "number" ||
    typeof e.kind !== "number" ||
    typeof e.content !== "string" ||
    typeof e.sig !== "string" ||
    !Array.isArray(e.tags) ||
    !e.tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === "string"))
  )
    return null;
  return e as unknown as NostrEvent;
};

const NIP44_SALT = encoder.encode("nip44-v2");

export const nip44ConversationKey = (secretKey: Uint8Array, pubkey: string) =>
  extract(sha256, secp256k1.getSharedSecret(secretKey, `02${pubkey}`).subarray(1, 33), NIP44_SALT);

const paddedLength = (length: number) => {
  if (length <= 32) return 32;
  const nextPower = 1 << (Math.floor(Math.log2(length - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((length - 1) / chunk) + 1);
};

const messageKeys = (conversationKey: Uint8Array, nonce: Uint8Array) => {
  const keys = expand(sha256, conversationKey, nonce, 76);
  return {
    chachaKey: keys.subarray(0, 32),
    chachaNonce: keys.subarray(32, 44),
    hmacKey: keys.subarray(44, 76),
  };
};

export const nip44Encrypt = (
  plaintext: string,
  conversationKey: Uint8Array,
  nonce: Uint8Array = randomBytes(32),
) => {
  const bytes = encoder.encode(plaintext);
  if (bytes.length < 1 || bytes.length > 65535)
    throw new Error("NIP-44 messages are 1–65535 bytes");
  const padded = new Uint8Array(2 + paddedLength(bytes.length));
  new DataView(padded.buffer).setUint16(0, bytes.length);
  padded.set(bytes, 2);
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(conversationKey, nonce);
  const ciphertext = chacha20(chachaKey, chachaNonce, padded);
  const mac = hmac(sha256, hmacKey, concatBytes(nonce, ciphertext));
  return Buffer.from(concatBytes(new Uint8Array([2]), nonce, ciphertext, mac)).toString("base64");
};

/** The plaintext, or null for anything that isn't an authentic NIP-44 v2 payload. */
export const nip44Decrypt = (payload: string, conversationKey: Uint8Array): string | null => {
  const data = new Uint8Array(Buffer.from(payload, "base64"));
  if (data.length < 99 || data[0] !== 2) return null;
  const nonce = data.subarray(1, 33);
  const ciphertext = data.subarray(33, data.length - 32);
  const mac = data.subarray(data.length - 32);
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(conversationKey, nonce);
  const expected = hmac(sha256, hmacKey, concatBytes(nonce, ciphertext));
  if (!equalBytes(expected, mac)) return null;
  const padded = chacha20(chachaKey, chachaNonce, ciphertext);
  const length = new DataView(padded.buffer, padded.byteOffset).getUint16(0);
  if (length < 1 || padded.length !== 2 + paddedLength(length)) return null;
  return decoder.decode(padded.subarray(2, 2 + length));
};

const equalBytes = (a: Uint8Array, b: Uint8Array) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
};

export interface Rumor {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly kind: number;
  readonly tags: ReadonlyArray<ReadonlyArray<string>>;
  readonly content: string;
}

/** NIP-59 backdates seals and wraps up to two days so their times don't reveal the message's. */
const TWO_DAYS = 2 * 24 * 60 * 60;
const randomPast = (now: number) =>
  now - (new DataView(randomBytes(4).buffer).getUint32(0) % TWO_DAYS);

/**
 * A kind 14 message to `recipient`, wrapped twice: once for them and once for the sender's own
 * keys (NIP-17 keeps the sender a copy). Each wrap is signed by a fresh random key.
 */
export const giftWrapDm = (input: {
  readonly senderKey: Uint8Array;
  readonly recipient: string;
  /** More keys to wrap the same message for: the recipient's and sender's other keys. */
  readonly alsoTo?: ReadonlyArray<string>;
  readonly content: string;
  readonly now: number;
}) => {
  const sender = publicKeyOf(input.senderKey);
  const unsigned = {
    pubkey: sender,
    created_at: input.now,
    kind: KIND.privateDm,
    tags: [["p", input.recipient]],
    content: input.content,
  };
  const rumor: Rumor = { ...unsigned, id: computeEventId(unsigned) };
  const wrapFor = (to: string) => {
    const seal = signEvent(input.senderKey, {
      kind: KIND.seal,
      created_at: randomPast(input.now),
      tags: [],
      content: nip44Encrypt(JSON.stringify(rumor), nip44ConversationKey(input.senderKey, to)),
    });
    const wrapKey = schnorr.utils.randomPrivateKey();
    return signEvent(wrapKey, {
      kind: KIND.giftWrap,
      created_at: randomPast(input.now),
      tags: [["p", to]],
      content: nip44Encrypt(JSON.stringify(seal), nip44ConversationKey(wrapKey, to)),
    });
  };
  const keys = new Set([input.recipient, sender, ...(input.alsoTo ?? [])]);
  return { rumor, wraps: [...keys].map(wrapFor) };
};

/** The kind 14 inside a wrap addressed to this key, or null if it's forged or not a DM. */
export const unwrapGiftWrap = (secretKey: Uint8Array, wrap: NostrEvent): Rumor | null => {
  if (wrap.kind !== KIND.giftWrap || !hasValidSignature(wrap)) return null;
  const sealJson = nip44Decrypt(wrap.content, nip44ConversationKey(secretKey, wrap.pubkey));
  const seal = sealJson === null ? null : asNostrEvent(safeJson(sealJson));
  if (!seal || seal.kind !== KIND.seal || !hasValidSignature(seal)) return null;
  const rumorJson = nip44Decrypt(seal.content, nip44ConversationKey(secretKey, seal.pubkey));
  const rumor = rumorJson === null ? null : (safeJson(rumorJson) as Rumor | null);
  if (
    !rumor ||
    typeof rumor.content !== "string" ||
    !Array.isArray(rumor.tags) ||
    rumor.kind !== KIND.privateDm ||
    // The seal's signer is the real sender; a rumor claiming someone else is forged.
    rumor.pubkey !== seal.pubkey ||
    computeEventId(rumor) !== rumor.id
  )
    return null;
  return rumor;
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const THREAD_SHARE_LEVELS: ReadonlyArray<TeamRelayThreadShareLevel> = [
  "view",
  "comment",
  "suggest",
  "prompt",
  "full",
];
const threadShareRank = (level: TeamRelayThreadShareLevel) => THREAD_SHARE_LEVELS.indexOf(level);

const MIN_LEVEL: Record<TeamRelayThreadAction, TeamRelayThreadShareLevel> = {
  view: "view",
  view_diffs: "view",
  comment: "comment",
  send_prompt: "prompt",
  interrupt: "prompt",
  answer_approval: "full",
  change_settings: "full",
  manage_sharing: "full",
};

export type ThreadActionDecision = "allow" | "queued_for_owner" | "deny";

/**
 * `botThread`: the thread mirrors a live bot's conversation (team-relay docs/bots.md §6), where the
 * asker, shared at `prompt`, also answers the bot's approvals. The host passes it from its own
 * records, and only while the bot is enabled here.
 */
export const decideThreadAction = (
  level: TeamRelayThreadShareLevel,
  action: TeamRelayThreadAction,
  options: { readonly botThread?: boolean } = {},
): ThreadActionDecision => {
  const min =
    action === "answer_approval" && options.botThread === true ? "prompt" : MIN_LEVEL[action];
  if (threadShareRank(level) >= threadShareRank(min)) return "allow";
  if (action === "send_prompt" && level === "suggest") return "queued_for_owner";
  return "deny";
};

const THREAD_GRANT_TTL_SECONDS = 24 * 60 * 60;
const THREAD_GRANT_MAX_SKEW_SECONDS = 5 * 60;
const THREAD_ACTIONS = new Set<string>(Object.keys(MIN_LEVEL));

interface GrantContext {
  readonly relayPubkey: string;
  readonly threadId: string;
  readonly pubkey: string;
}

/** Signer, thread and key: everything about a grant but its freshness and revocation. */
const grantIdentityProblem = (grant: NostrEvent, ctx: GrantContext) => {
  if (grant.kind !== KIND.threadGrant) return "malformed";
  if (!hasValidSignature(grant)) return "bad_signature";
  if (grant.pubkey !== ctx.relayPubkey) return "wrong_signer";
  for (const name of ["d", "h", "p", "expiration"])
    if (countTags(grant, name) !== 1) return "malformed";
  if (tagValue(grant, "h") !== ctx.threadId) return "wrong_thread";
  if (tagValue(grant, "p") !== ctx.pubkey) return "wrong_pubkey";
  if (tagValue(grant, "d") !== `${ctx.threadId}:${ctx.pubkey}`) return "malformed";
  return undefined;
};

const verifyThreadGrant = (grant: NostrEvent, ctx: GrantContext & { readonly now: number }) => {
  const problem = grantIdentityProblem(grant, ctx);
  if (problem) return { ok: false as const, reason: problem };
  const revoked = countTags(grant, "revoked");
  if (revoked + countTags(grant, "level") !== 1) return { ok: false as const, reason: "malformed" };
  const expiresAt = Number(tagValue(grant, "expiration"));
  if (!Number.isSafeInteger(expiresAt) || expiresAt > grant.created_at + THREAD_GRANT_TTL_SECONDS)
    return { ok: false as const, reason: "malformed" };
  if (revoked === 1) return { ok: false as const, reason: "revoked" };
  const level = tagValue(grant, "level") as TeamRelayThreadShareLevel;
  if (!THREAD_SHARE_LEVELS.includes(level)) return { ok: false as const, reason: "malformed" };
  if (grant.created_at > ctx.now + THREAD_GRANT_MAX_SKEW_SECONDS)
    return { ok: false as const, reason: "from_the_future" };
  if (expiresAt <= ctx.now) return { ok: false as const, reason: "expired" };
  return { ok: true as const, level, owner: countTags(grant, "owner") > 0 };
};

/** The newest authentic grant, revocations included, so a forged "newer" one can't hide a revocation. */
const latestThreadGrant = (grants: Iterable<NostrEvent>, ctx: GrantContext) => {
  let best: NostrEvent | undefined;
  for (const grant of grants) {
    if (grantIdentityProblem(grant, ctx)) continue;
    if (
      !best ||
      grant.created_at > best.created_at ||
      (grant.created_at === best.created_at && grant.id < best.id)
    )
      best = grant;
  }
  return best;
};

const threadActionOf = (event: Pick<NostrEvent, "tags">) => {
  const values = event.tags.filter((t) => t[0] === "action");
  const name = values.length === 1 ? values[0]![1] : undefined;
  return name !== undefined && THREAD_ACTIONS.has(name)
    ? (name as TeamRelayThreadAction)
    : undefined;
};

/**
 * What a T3 host does with a collaborator's kind 4010: checks the action's own signature, takes
 * the newest relay-signed grant for its sender, verifies it, and applies the level table.
 */
export const authorizeThreadAction = (input: {
  readonly action: NostrEvent;
  readonly grants: Iterable<NostrEvent>;
  readonly relayPubkey: string;
  readonly threadId: string;
  readonly now: number;
  readonly botThread?: boolean;
}): {
  readonly decision: ThreadActionDecision;
  readonly reason?: string;
  readonly action?: TeamRelayThreadAction;
  readonly level?: TeamRelayThreadShareLevel;
} => {
  const { action } = input;
  if (action.kind !== KIND.threadAction || !hasValidSignature(action))
    return { decision: "deny", reason: "bad_action" };
  if (countTags(action, "h") !== 1 || countTags(action, "action") !== 1)
    return { decision: "deny", reason: "bad_action" };
  if (tagValue(action, "h") !== input.threadId) return { decision: "deny", reason: "wrong_thread" };
  const name = threadActionOf(action);
  if (!name) return { decision: "deny", reason: "unknown_action" };
  const ctx = { relayPubkey: input.relayPubkey, threadId: input.threadId, pubkey: action.pubkey };
  const latest = latestThreadGrant(input.grants, ctx);
  if (!latest) return { decision: "deny", reason: "no_grant", action: name };
  const check = verifyThreadGrant(latest, { ...ctx, now: input.now });
  if (!check.ok) return { decision: "deny", reason: check.reason, action: name };
  return {
    decision: decideThreadAction(check.level, name, { botThread: input.botThread === true }),
    action: name,
    level: check.level,
  };
};

/** What a kind 4010 carries for the host, as JSON content. */
export const ThreadActionPayload = Schema.fromJsonString(
  Schema.Struct({
    text: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
    decision: Schema.optionalKey(Schema.Literals(["accept", "decline"])),
    /** With action `view`: the sender ends their own share (Messaging's Leave). */
    leave: Schema.optionalKey(Schema.Literal(true)),
    writeWindow: Schema.optionalKey(BotWriteWindowChoice),
    endWriteWindow: Schema.optionalKey(Schema.String),
  }),
);

/** A kind 0 profile's content; only the name, picture and bot flag are read. */
export const ProfileContent = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.optionalKey(Schema.Unknown),
    display_name: Schema.optionalKey(Schema.Unknown),
    picture: Schema.optionalKey(Schema.Unknown),
    /** NIP-24: the key is a bot's. Team Relay requires it on a bot's profile. */
    bot: Schema.optionalKey(Schema.Unknown),
  }),
);

const decodeProfile = Schema.decodeOption(ProfileContent);

export const profileName = (content: string) => {
  const decoded = decodeProfile(content);
  if (decoded._tag === "None") return undefined;
  const name = decoded.value.display_name ?? decoded.value.name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
};

const MAX_PICTURE_URL = 2048;

/** A kind 0's `picture`, only as an absolute http(s) URL; clients load it in an `<img>`. */
export const profilePicture = (content: string) => {
  const decoded = decodeProfile(content);
  if (decoded._tag === "None") return undefined;
  const picture = decoded.value.picture;
  if (typeof picture !== "string" || picture.length > MAX_PICTURE_URL) return undefined;
  const url = URL.parse(picture.trim());
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : undefined;
};

/** A kind 0 that says `"bot": true` (NIP-24). */
export const profileIsBot = (content: string) => {
  const decoded = decodeProfile(content);
  return decoded._tag === "Some" && decoded.value.bot === true;
};

/**
 * NIP-10 marked `e` tags for a kind 9 reply in the thread under `rootId`. `replyTo` names the
 * direct parent when it isn't the root; `["also", "channel"]` shows the reply in the channel too.
 */
export const threadReplyTags = (input: {
  readonly rootId: string;
  readonly replyTo?: string | undefined;
  readonly alsoToChannel?: boolean | undefined;
}): Array<Array<string>> => [
  ["e", input.rootId, "", "root"],
  ...(input.replyTo !== undefined && input.replyTo !== input.rootId
    ? [["e", input.replyTo, "", "reply"]]
    : []),
  ...(input.alsoToChannel === true ? [["also", "channel"]] : []),
];

/** What `threadReplyTags` wrote, read back; a message outside any thread has no `rootId`. */
export const threadRefsOf = (event: Pick<NostrEvent, "tags">) => {
  const marked = (marker: string) =>
    event.tags.find((tag) => tag[0] === "e" && tag[3] === marker)?.[1];
  const rootId = marked("root");
  const replyTo = marked("reply");
  return {
    ...(rootId === undefined ? {} : { rootId }),
    ...(rootId === undefined || replyTo === undefined ? {} : { replyTo }),
    alsoToChannel: event.tags.some((tag) => tag[0] === "also" && tag[1] === "channel"),
  };
};

/** The most of a bot's message text the relay is sent. */
export const BOT_POST_TEXT_LIMIT = 16 * 1024;

export const boundedPostText = (text: string) =>
  text.length >= BOT_POST_TEXT_LIMIT
    ? text.slice(0, BOT_POST_TEXT_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : text;

/**
 * A bot's message carries an `["ai", "bot", <on behalf of>?]` tag for clients to badge; the text
 * stays the bot's own. `onBehalfOf` is a display name, never an email.
 */
export const botPost = (text: string, onBehalfOf: string | undefined) => {
  const name = onBehalfOf?.replaceAll(/\s+/gu, " ").trim().slice(0, 80) ?? "";
  return {
    content: boundedPostText(text),
    tags: [["ai", "bot", ...(name === "" ? [] : [name])]],
  };
};

/** NIP-27 mentions: one `p` tag per person or bot. The relay refuses one naming a non-member. */
export const mentionTags = (pubkeys: ReadonlyArray<string>): Array<Array<string>> =>
  [...new Set(pubkeys)].map((pubkey) => ["p", pubkey]);

/** A NIP-25 reaction (kind 7); its content is the emoji. */
export const reactionTags = (input: {
  readonly groupId: string;
  readonly eventId: string;
  readonly author?: string | undefined;
}): Array<Array<string>> => [
  ["h", input.groupId],
  ["e", input.eventId],
  ...(input.author === undefined ? [] : [["p", input.author]]),
];

/** NIP-29 put-user (kind 9000). A third `p` value sets the channel role. */
export const putUserTags = (input: {
  readonly groupId: string;
  readonly people: ReadonlyArray<string>;
  readonly role?: TeamRelayChannelRole | undefined;
}): Array<Array<string>> => [
  ["h", input.groupId],
  ...input.people.map((pubkey) =>
    input.role === undefined ? ["p", pubkey] : ["p", pubkey, input.role],
  ),
];

/** NIP-29 remove-user (kind 9001). */
export const removeUserTags = (input: {
  readonly groupId: string;
  readonly pubkey: string;
}): Array<Array<string>> => [
  ["h", input.groupId],
  ["p", input.pubkey],
];

/** NIP-29 edit-metadata (kind 9002). The relay takes `name` and `about`; archiving is kind 9008. */
export const editMetadataTags = (input: {
  readonly groupId: string;
  readonly name?: string | undefined;
  readonly about?: string | undefined;
}): Array<Array<string>> => [
  ["h", input.groupId],
  ...(input.name === undefined ? [] : [["name", input.name]]),
  ...(input.about === undefined ? [] : [["about", input.about]]),
];

const DEFAULT_SEARCH_LIMIT = 50;

/** A NIP-50 `REQ` filter for chat messages. The relay limits it to what this key may read. */
export const searchFilter = (input: TeamRelayChatSearchInput) => ({
  kinds: [KIND.chat],
  search: input.query,
  ...(input.groupIds === undefined ? {} : { "#h": [...input.groupIds] }),
  ...(input.authors === undefined ? {} : { authors: [...input.authors] }),
  ...(input.since === undefined ? {} : { since: input.since }),
  ...(input.until === undefined ? {} : { until: input.until }),
  limit: input.limit ?? DEFAULT_SEARCH_LIMIT,
});

/**
 * NIP-78 read cursors: one kind 30078 event per person, tagged `["d", READ_CURSORS_D_TAG]`,
 * its content NIP-44-encrypted to the author's own key. Cursors are keyed by
 * `teamRelayConversationKey`. The relay must accept kind 30078 before this is published.
 */
export const READ_CURSORS_D_TAG = "trucode:read-cursors";

export const ReadCursorsContent = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    cursors: Schema.Record(Schema.String, TeamRelayReadCursor),
  }),
);

/** The client operation id of a mutation; a retry resends the same signed event. */
export const operationTag = (clientOperationId: string): Array<string> => ["op", clientOperationId];

/** NIP-29 delete-group (kind 9008), which the relay turns into an archive for org admins. */
export const archiveChannelTags = (groupId: string): Array<Array<string>> => [["h", groupId]];

/** A channel's whole pin list (kind 39010), newest first; publishing replaces the last one. */
export const channelPinsTags = (input: {
  readonly groupId: string;
  readonly pins: ReadonlyArray<string>;
}): Array<Array<string>> => [
  ["h", input.groupId],
  ["d", input.groupId],
  ...input.pins.map((eventId) => ["e", eventId]),
];

/** The `d` tags of a person's private kind 30078 state. None carries a group tag. */
export const PRIVATE_STATE_D_TAGS = [
  READ_CURSORS_D_TAG,
  "trucode:notify-prefs",
  "trucode:saved",
  "trucode:drafts",
] as const;

/**
 * Version 2 private state: the inner JSON NIP-44-encrypted once per active device key of the
 * person, so each of their servers running The Hub can read it. Revoked keys are dropped on the next
 * write.
 */
export const PrivateStateEnvelope = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(2),
    keys: Schema.Record(Schema.String.check(Schema.isPattern(HEX64)), Schema.String),
  }),
);

const RevisionedCursor = Schema.Struct({
  ...TeamRelayReadCursor.fields,
  /** Bumped on every change; a write with a lower `rev` loses. */
  rev: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/** Read cursors inside a v2 envelope: per conversation, and per thread root within it. */
export const ReadCursorsContentV2 = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(2),
    cursors: Schema.Record(
      Schema.String,
      Schema.Struct({
        ...RevisionedCursor.fields,
        manualUnreadAfterEventId: Schema.optionalKey(Schema.String.check(Schema.isPattern(HEX64))),
        roots: Schema.optionalKey(Schema.Record(Schema.String, RevisionedCursor)),
      }),
    ),
  }),
);
