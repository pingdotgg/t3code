import { describe, expect, it } from "@effect/vitest";
import { hexToBytes } from "@noble/hashes/utils";
import * as Schema from "effect/Schema";
import { wakeFreshness, WAKE_MAX_AGE_SECONDS, WAKE_MAX_FUTURE_SECONDS } from "./wakeProof.ts";

import {
  authorizeThreadAction,
  BOT_POST_TEXT_LIMIT,
  botPost,
  computeEventId,
  editMetadataTags,
  giftWrapDm,
  KIND,
  mentionTags,
  nip44ConversationKey,
  nip44Decrypt,
  nip44Encrypt,
  publicKeyOf,
  putUserTags,
  reactionTags,
  READ_CURSORS_D_TAG,
  ReadCursorsContent,
  ReadCursorsContentV2,
  PrivateStateEnvelope,
  PRIVATE_STATE_D_TAGS,
  archiveChannelTags,
  channelPinsTags,
  operationTag,
  profilePicture,
  removeUserTags,
  searchFilter,
  signEvent,
  threadRefsOf,
  threadReplyTags,
  unwrapGiftWrap,
  type NostrEvent,
} from "./nostr.ts";

const decodeReadCursors = Schema.decodeSync(ReadCursorsContent);
const encodeReadCursors = Schema.encodeSync(ReadCursorsContent);

const key = (n: number) => new Uint8Array(32).fill(n);
const ALICE = key(1);
const BOB = key(2);
const MALLORY = key(3);
const RELAY = key(9);
const NOW = 1_765_000_000;

describe("NIP-44 v2", () => {
  // From the NIP-44 test vectors: sec1 = 1, sec2 = 2, nonce = 1, plaintext "a".
  it("matches the published vector", () => {
    const conversation = nip44ConversationKey(
      hexToBytes("0000000000000000000000000000000000000000000000000000000000000001"),
      publicKeyOf(hexToBytes("0000000000000000000000000000000000000000000000000000000000000002")),
    );
    expect(Buffer.from(conversation).toString("hex")).toBe(
      "c41c775356fd92eadc63ff5a0dc1da211b268cbea22316767095b2871ea1412d",
    );
    const nonce = hexToBytes("0000000000000000000000000000000000000000000000000000000000000001");
    expect(nip44Encrypt("a", conversation, nonce)).toBe(
      "AgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABee0G5VSK0/9YypIObAtDKfYEAjD35uVkHyB0F4DwrcNaCXlCWZKaArsGrY6M9wnuTMxWfp1RTN9Xga8no+kF5Vsb",
    );
  });

  it("round-trips between two keys and refuses a tampered payload", () => {
    const payload = nip44Encrypt("hello there", nip44ConversationKey(ALICE, publicKeyOf(BOB)));
    expect(nip44Decrypt(payload, nip44ConversationKey(BOB, publicKeyOf(ALICE)))).toBe(
      "hello there",
    );
    const bytes = Buffer.from(payload, "base64");
    bytes[40] = bytes[40]! ^ 1;
    expect(
      nip44Decrypt(bytes.toString("base64"), nip44ConversationKey(BOB, publicKeyOf(ALICE))),
    ).toBe(null);
  });
});

describe("gift wraps", () => {
  it("only the recipient and the sender's own copy open a DM, and the seal names the sender", () => {
    const { rumor, wraps } = giftWrapDm({
      senderKey: ALICE,
      recipient: publicKeyOf(BOB),
      content: "confidential",
      now: NOW,
    });
    expect(wraps).toHaveLength(2);
    const [toBob, toAlice] = wraps as [NostrEvent, NostrEvent];
    expect(toBob.pubkey).not.toBe(publicKeyOf(ALICE));
    expect(unwrapGiftWrap(BOB, toBob)).toMatchObject({ id: rumor.id, content: "confidential" });
    expect(unwrapGiftWrap(ALICE, toAlice)).toMatchObject({ id: rumor.id });
    expect(unwrapGiftWrap(MALLORY, toBob)).toBe(null);
  });

  it("refuses a rumor that claims someone other than the seal's signer", () => {
    const unsigned = {
      pubkey: publicKeyOf(ALICE),
      created_at: NOW,
      kind: KIND.privateDm,
      tags: [["p", publicKeyOf(BOB)]],
      content: "from Alice, honest",
    };
    const rumor = { ...unsigned, id: computeEventId(unsigned) };
    const bob = publicKeyOf(BOB);
    const seal = signEvent(MALLORY, {
      kind: KIND.seal,
      created_at: NOW,
      tags: [],
      content: nip44Encrypt(JSON.stringify(rumor), nip44ConversationKey(MALLORY, bob)),
    });
    const wrapKey = key(7);
    const wrap = signEvent(wrapKey, {
      kind: KIND.giftWrap,
      created_at: NOW,
      tags: [["p", bob]],
      content: nip44Encrypt(JSON.stringify(seal), nip44ConversationKey(wrapKey, bob)),
    });
    expect(unwrapGiftWrap(BOB, wrap)).toBe(null);
  });
});

describe("authorizeThreadAction", () => {
  const thread = "t3-abc";
  const grant = (pubkey: string, level: string, signer = RELAY) =>
    signEvent(signer, {
      kind: KIND.threadGrant,
      created_at: NOW,
      content: "",
      tags: [
        ["d", `${thread}:${pubkey}`],
        ["h", thread],
        ["p", pubkey],
        ["level", level],
        ["expiration", String(NOW + 86_400)],
      ],
    });
  const action = (name: string) =>
    signEvent(BOB, {
      kind: KIND.threadAction,
      created_at: NOW,
      content: "{}",
      tags: [
        ["h", thread],
        ["action", name],
      ],
    });
  const check = (name: string, grants: ReadonlyArray<NostrEvent>, botThread?: boolean) =>
    authorizeThreadAction({
      action: action(name),
      grants,
      relayPubkey: publicKeyOf(RELAY),
      threadId: thread,
      now: NOW,
      ...(botThread === undefined ? {} : { botThread }),
    }).decision;

  it("allows each action from its level up, and nothing above", () => {
    const bob = publicKeyOf(BOB);
    expect(check("comment", [grant(bob, "view")])).toBe("deny");
    expect(check("send_prompt", [grant(bob, "comment")])).toBe("deny");
    expect(check("send_prompt", [grant(bob, "prompt")])).toBe("allow");
    expect(check("answer_approval", [grant(bob, "prompt")])).toBe("deny");
    expect(check("answer_approval", [grant(bob, "full")])).toBe("allow");
    expect(check("send_prompt", [grant(bob, "suggest")])).toBe("queued_for_owner");
  });

  it("in a live bot's thread, a prompt share answers approvals and still changes nothing else", () => {
    const bob = publicKeyOf(BOB);
    expect(check("answer_approval", [grant(bob, "prompt")], true)).toBe("allow");
    expect(check("answer_approval", [grant(bob, "suggest")], true)).toBe("deny");
    expect(check("change_settings", [grant(bob, "prompt")], true)).toBe("deny");
    expect(check("answer_approval", [grant(bob, "prompt")], false)).toBe("deny");
  });

  it("ignores grants not signed by the pinned relay key", () => {
    expect(check("send_prompt", [grant(publicKeyOf(BOB), "full", MALLORY)])).toBe("deny");
  });
});

describe("chat tags", () => {
  const ROOT = "1".repeat(64);
  const PARENT = "2".repeat(64);
  const AUTHOR = "a".repeat(64);

  it("writes NIP-10 thread markers that read back the same", () => {
    expect(threadRefsOf({ tags: threadReplyTags({ rootId: ROOT }) })).toEqual({
      rootId: ROOT,
      alsoToChannel: false,
    });
    const nested = threadReplyTags({ rootId: ROOT, replyTo: PARENT, alsoToChannel: true });
    expect(nested).toEqual([
      ["e", ROOT, "", "root"],
      ["e", PARENT, "", "reply"],
      ["also", "channel"],
    ]);
    expect(threadRefsOf({ tags: nested })).toEqual({
      rootId: ROOT,
      replyTo: PARENT,
      alsoToChannel: true,
    });
    expect(threadRefsOf({ tags: [["h", "general"]] })).toEqual({ alsoToChannel: false });
  });

  it("matches the relay's kinds and tags for reactions, mentions and moderation", () => {
    expect([KIND.reaction, KIND.groupRemoveUser, KIND.groupEditMetadata, KIND.appData]).toEqual([
      7, 9001, 9002, 30078,
    ]);
    expect(reactionTags({ groupId: "general", eventId: ROOT, author: AUTHOR })).toEqual([
      ["h", "general"],
      ["e", ROOT],
      ["p", AUTHOR],
    ]);
    expect(mentionTags([AUTHOR, AUTHOR])).toEqual([["p", AUTHOR]]);
    expect(putUserTags({ groupId: "general", people: [AUTHOR], role: "admin" })).toEqual([
      ["h", "general"],
      ["p", AUTHOR, "admin"],
    ]);
    expect(removeUserTags({ groupId: "general", pubkey: AUTHOR })).toEqual([
      ["h", "general"],
      ["p", AUTHOR],
    ]);
    expect(editMetadataTags({ groupId: "general", about: "" })).toEqual([
      ["h", "general"],
      ["about", ""],
    ]);
  });

  it("scopes a NIP-50 search with filter keys, not query operators", () => {
    expect(searchFilter({ query: "deploy", groupIds: ["general"], authors: [AUTHOR] })).toEqual({
      kinds: [KIND.chat],
      search: "deploy",
      "#h": ["general"],
      authors: [AUTHOR],
      limit: 50,
    });
  });

  it("round-trips read cursors", () => {
    expect(READ_CURSORS_D_TAG).toBe("trucode:read-cursors");
    const json = JSON.stringify({ v: 1, cursors: { "g:general": { eventId: ROOT, at: 5 } } });
    const decoded = decodeReadCursors(json);
    expect(encodeReadCursors(decoded)).toBe(json);
  });

  it("keeps pins off the relay's group-roles kind and archives with delete-group", () => {
    expect([KIND.groupArchive, KIND.groupPins]).toEqual([9008, 39010]);
    expect(Object.values(KIND)).not.toContain(39003);
    expect(archiveChannelTags("general")).toEqual([["h", "general"]]);
    expect(channelPinsTags({ groupId: "general", pins: [ROOT, PARENT] })).toEqual([
      ["h", "general"],
      ["d", "general"],
      ["e", ROOT],
      ["e", PARENT],
    ]);
    expect(operationTag("op_0123456789")).toEqual(["op", "op_0123456789"]);
  });

  it("round-trips multi-key private state with per-root read cursors", () => {
    expect(PRIVATE_STATE_D_TAGS).toContain(READ_CURSORS_D_TAG);
    const envelope = JSON.stringify({ v: 2, keys: { [AUTHOR]: "ciphertext" } });
    const codec = PrivateStateEnvelope;
    expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(envelope))).toBe(envelope);
    const cursors = JSON.stringify({
      v: 2,
      cursors: {
        "g:general": {
          eventId: ROOT,
          at: 5,
          rev: 2,
          manualUnreadAfterEventId: PARENT,
          roots: { [ROOT]: { eventId: PARENT, at: 6, rev: 1 } },
        },
      },
    });
    const v2 = ReadCursorsContentV2;
    expect(Schema.encodeSync(v2)(Schema.decodeSync(v2)(cursors))).toBe(cursors);
    expect(() => decodeReadCursors(cursors)).toThrow();
  });
});

describe("botPost", () => {
  it("tags every bot message without adding to its text", () => {
    expect(botPost("Done.", "Ada\nLovelace")).toEqual({
      content: "Done.",
      tags: [["ai", "bot", "Ada Lovelace"]],
    });
    expect(botPost("Daily digest", undefined)).toEqual({
      content: "Daily digest",
      tags: [["ai", "bot"]],
    });
  });

  it("cuts a long answer to the limit", () => {
    const { content } = botPost("x".repeat(BOT_POST_TEXT_LIMIT * 2), "Ada");
    expect(content.length).toBe(BOT_POST_TEXT_LIMIT);
    expect(content.endsWith("…")).toBe(true);
  });
});

describe("wakeFreshness", () => {
  it("wakes on messages from the last ten minutes, allowing two minutes of clock skew", () => {
    const now = 1_765_000_000;
    const at = (created_at: number) => wakeFreshness({ created_at }, now);
    expect(at(now)).toBe("fresh");
    expect(at(now - WAKE_MAX_AGE_SECONDS)).toBe("fresh");
    expect(at(now - WAKE_MAX_AGE_SECONDS - 1)).toBe("stale");
    expect(at(now + WAKE_MAX_FUTURE_SECONDS)).toBe("fresh");
    expect(at(now + WAKE_MAX_FUTURE_SECONDS + 1)).toBe("future");
  });
});

describe("profilePicture", () => {
  it("reads only an absolute http(s) picture URL from a kind 0 profile", () => {
    const picture = (value: unknown) =>
      profilePicture(JSON.stringify({ name: "Ada", picture: value }));
    expect(picture("https://cdn.example.com/ada.png")).toBe("https://cdn.example.com/ada.png");
    expect(picture(" http://cdn.example.com/a b.png ")).toBe("http://cdn.example.com/a%20b.png");
    expect(picture("javascript:alert(1)")).toBeUndefined();
    expect(picture("data:image/png;base64,AAAA")).toBeUndefined();
    expect(picture("/relative.png")).toBeUndefined();
    expect(picture(42)).toBeUndefined();
    expect(picture(`https://cdn.example.com/${"a".repeat(2048)}`)).toBeUndefined();
    expect(profilePicture(JSON.stringify({ name: "Ada" }))).toBeUndefined();
    expect(profilePicture("not json")).toBeUndefined();
  });
});
