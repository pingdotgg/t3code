import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  TeamRelayAdminAction,
  TeamRelayComplianceAction,
  TeamRelayComplianceResult,
  TeamRelayOrg,
  TeamRelayResolvedKey,
  TeamRelayStatus,
} from "./teamRelay.ts";
import {
  TEAM_RELAY_CONVERSATION_CAPABILITIES,
  teamRelayConversationClass,
} from "./teamRelayCapabilities.ts";
import {
  TeamRelayChatAction,
  TeamRelayChatActionResult,
  TeamRelayChatChannel,
  TeamRelayChatHistory,
  TeamRelayChatHistoryInput,
  TeamRelayChatMessage,
  teamRelayForwardComment,
  teamRelayForwardWithComment,
} from "./teamRelayChat.ts";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const OP = "op_0123456789";
const ROOT = "1".repeat(64);
const PARENT = "2".repeat(64);

const message = {
  id: ROOT,
  author: ALICE,
  createdAt: 1_765_000_000,
  content: "hi @bob",
  edited: false,
  attachments: [],
};

const decodeMessage = Schema.decodeSync(TeamRelayChatMessage);
const decodeUnknownMessage = Schema.decodeUnknownSync(TeamRelayChatMessage);
const decodeAction = Schema.decodeUnknownSync(TeamRelayChatAction);
const decodeAdminAction = Schema.decodeUnknownSync(TeamRelayAdminAction);

const roundTrips = <S extends Schema.Codec<unknown, unknown>>(schema: S, value: unknown) => {
  const decoded = Schema.decodeUnknownSync(schema)(value);
  expect(Schema.encodeSync(schema)(decoded)).toEqual(value);
};

describe("Team Relay chat protocol", () => {
  it.each([
    [
      "thread reply",
      {
        _tag: "post",
        groupId: "general",
        content: "yes",
        rootId: ROOT,
        replyTo: PARENT,
        alsoToChannel: true,
        mentions: [BOB],
      },
    ],
    ["reaction", { _tag: "react", groupId: "general", eventId: ROOT, author: ALICE, emoji: "👍" }],
    ["put-user", { _tag: "putUser", groupId: "general", people: [BOB], role: "admin" }],
    ["remove-user", { _tag: "removeUser", groupId: "general", pubkey: BOB }],
    [
      "edit-metadata",
      { _tag: "editMetadata", groupId: "general", name: "General", about: "Say hi" },
    ],
    [
      "read cursor",
      {
        _tag: "setReadCursor",
        conversation: { _tag: "confidential", peer: BOB },
        cursor: { eventId: ROOT, at: 1 },
      },
    ],
    [
      "cleared read cursor",
      {
        _tag: "setReadCursor",
        conversation: { _tag: "confidential", peer: BOB },
        cursor: null,
      },
    ],
    ["mark all read", { _tag: "markAllRead" }],
    [
      "search",
      {
        _tag: "search",
        search: {
          query: "deploy",
          groupIds: ["general"],
          authors: [ALICE],
          since: 1,
          until: 2,
          limit: 20,
        },
      },
    ],
    [
      "post with an operation id",
      { _tag: "post", groupId: "general", content: "x", clientOperationId: OP },
    ],
    ["archive", { _tag: "archiveChannel", groupId: "general", clientOperationId: OP }],
    ["restore", { _tag: "restoreChannel", groupId: "general" }],
    ["pin", { _tag: "pin", groupId: "general", eventId: ROOT, pinned: true }],
    [
      "fetch-around",
      {
        _tag: "fetchAround",
        around: { conversation: { _tag: "group", groupId: "general" }, eventId: ROOT, before: 20 },
      },
    ],
  ])("round-trips a %s action", (_name, action) => {
    roundTrips(TeamRelayChatAction, action);
  });

  it("round-trips a threaded, mentioned, reacted message and its search hit", () => {
    const threaded = {
      ...message,
      rootId: ROOT,
      replyTo: PARENT,
      alsoToChannel: false,
      replyCount: 0,
      mentions: [BOB],
      reactions: [{ emoji: "👍", count: 2, myEventId: PARENT }],
    };
    roundTrips(TeamRelayChatMessage, threaded);
    roundTrips(TeamRelayChatActionResult, { found: [{ groupId: "general", message: threaded }] });
  });

  it("round-trips a channel's topic and unread state", () => {
    roundTrips(TeamRelayChatChannel, {
      groupId: "general",
      name: "General",
      kind: "public",
      member: true,
      members: [ALICE],
      lastActivityAt: 2,
      about: "Say hi",
      readCursor: { eventId: ROOT, at: 1 },
      unreadCount: 3,
      mentionCount: 1,
    });
  });

  it("round-trips cursor pages, pins, archive and manual unread", () => {
    const cursor = { createdAt: 5, eventId: ROOT };
    roundTrips(TeamRelayChatHistoryInput, {
      conversation: { _tag: "group", groupId: "general" },
      cursor,
    });
    const page = { messages: [], activity: [], hasMore: true, nextCursor: cursor };
    roundTrips(TeamRelayChatHistory, page);
    roundTrips(TeamRelayChatActionResult, { around: { ...page, newerCursor: cursor } });
    roundTrips(TeamRelayChatMessage, { ...message, pinned: true, clientOperationId: OP });
    roundTrips(TeamRelayChatChannel, {
      groupId: "general",
      name: "General",
      kind: "public",
      member: true,
      members: [ALICE],
      lastActivityAt: 2,
      archived: true,
      pins: [ROOT],
      manualUnreadAfterEventId: PARENT,
    });
  });

  it("refuses an operation id that isn't a short token", () => {
    expect(() =>
      decodeAction({ _tag: "delete", groupId: "general", eventId: ROOT, clientOperationId: "x" }),
    ).toThrow();
  });

  it("keeps confidential DMs away from bots, forwarding and plaintext previews", () => {
    const confidential = TEAM_RELAY_CONVERSATION_CAPABILITIES.confidential_dm;
    expect(confidential).toMatchObject({
      maxPeople: 2,
      botsAllowed: false,
      eDiscovery: false,
      forwarding: false,
      botHandoff: false,
      notificationPreview: "generic_only",
      drafts: "local_only",
    });
    expect(teamRelayConversationClass({ _tag: "confidential", peer: BOB }, null)).toBe(
      "confidential_dm",
    );
    expect(teamRelayConversationClass({ _tag: "group", groupId: "x" }, "dm")).toBe("standard_dm");
    expect(teamRelayConversationClass({ _tag: "group", groupId: "x" }, "t3_thread")).toBe(
      "channel",
    );
  });

  it("still decodes what older servers send", () => {
    expect(decodeMessage(message)).toEqual(message);
    expect(
      decodeAction({
        _tag: "post",
        groupId: "general",
        content: "x",
      }),
    ).toEqual({ _tag: "post", groupId: "general", content: "x" });
  });

  it("refuses a put-user naming nobody", () => {
    expect(() =>
      decodeAction({
        _tag: "putUser",
        groupId: "general",
        people: [],
      }),
    ).toThrow();
  });

  it("carries the asker's email from resolvekey, and decodes a relay that omits it", () => {
    const resolved = {
      personId: "p1",
      displayName: "Ann",
      pubkeys: [ALICE],
      email: "ann@example.com",
    };
    roundTrips(TeamRelayResolvedKey, resolved);
    const { email: _email, ...withoutEmail } = resolved;
    roundTrips(TeamRelayResolvedKey, withoutEmail);
  });
});

describe("Team Relay compliance and retention", () => {
  const hold = {
    id: "h1",
    version: 2,
    caseId: "C-1",
    name: "Case",
    custodians: ["p1"],
    channels: [],
    query: null,
    from: null,
    to: null,
    status: "active",
    createdBy: "p2",
    createdAt: "2026-12-01T00:00:00Z",
  };
  const scope = {
    filters: { text: "invoice" },
    conversationTypes: ["dm", "confidential_dm"],
    actorTypes: ["bot"],
    includeVersions: true,
    caseId: "C-1",
  };

  it("never sends a finite retention", () => {
    expect(() =>
      decodeAdminAction({ _tag: "setRetention", scope: "org", target: "", keepDays: 30 }),
    ).toThrow();
    roundTrips(TeamRelayAdminAction, {
      _tag: "setRetention",
      scope: "org",
      target: "",
      keepDays: null,
    });
  });

  it("still shows legacy finite rules and reads keep-forever status", () => {
    const org = {
      settings: {
        membersCanCreateChannels: true,
        membersCanInvite: true,
        guestsEnabled: false,
        confidentialModeEnabled: true,
        threadShareCaps: {
          super_admin: "full",
          admin: "full",
          member: "prompt",
          multi_channel_guest: "view",
          single_channel_guest: "view",
        },
      },
      groups: [],
      grants: { confidential: [], compliance: [] },
      inviteRequests: [],
      retention: [
        { scope: "org", target: "", keepDays: 30, setBy: "cli:ops", setAt: "2026-01-01T00:00:00Z" },
      ],
      fullAccessShares: [],
    };
    roundTrips(TeamRelayOrg, org);
    roundTrips(TeamRelayOrg, {
      ...org,
      retentionPolicy: { mode: "keep_forever", legacyRulesSupersededAt: "2026-12-11T00:00:00Z" },
    });
  });

  it.each([
    ["release with a reason", { _tag: "releaseHold", holdId: "h1", reason: "Case closed" }],
    ["release from an older client", { _tag: "releaseHold", holdId: "h1" }],
  ])("round-trips a %s", (_name, action) => {
    roundTrips(TeamRelayAdminAction, action);
  });

  it.each([
    [
      "versioned hold update",
      { _tag: "updateHold", holdId: "h1", expectedVersion: 2, hold: { caseId: "C-1" } },
    ],
    ["scoped search", { _tag: "searchScope", scope, limit: 100 }],
    ["scope estimate", { _tag: "estimateScope", scope }],
    ["large export", { _tag: "startLargeExport", caseId: "C-1", scope }],
    ["large export status", { _tag: "largeExportStatus", jobId: "j1" }],
  ])("round-trips a %s", (_name, action) => {
    roundTrips(TeamRelayComplianceAction, action);
  });

  it.each([
    ["updated hold", { _tag: "holdUpdated", hold }],
    ["hold conflict", { _tag: "holdConflict", latestHold: { ...hold, version: 3 } }],
    [
      "estimate",
      {
        _tag: "estimateScope",
        estimate: {
          summary: "2 DMs",
          messages: 10,
          files: 1,
          bytes: 2048,
          confidentialMetadataOnly: 3,
        },
      },
    ],
    [
      "large export job",
      {
        _tag: "largeExport",
        job: {
          id: "j1",
          caseId: "C-1",
          state: "ready",
          parts: [{ index: 0, sha256: "f".repeat(64), bytes: 100 }],
          manifestSig: "sig",
          createdAt: "2026-12-11T00:00:00Z",
          expiresAt: null,
        },
      },
    ],
  ])("round-trips a %s result", (_name, result) => {
    roundTrips(TeamRelayComplianceResult, result);
  });

  it("decodes a bound compliance session, and the bare one older servers send", () => {
    const status = {
      url: "wss://relay.example",
      pubkey: ALICE,
      state: "connected",
      identity: null,
      detail: null,
      permissions: null,
      googleNonces: null,
      complianceSession: { expiresAt: "2026-12-11T01:00:00Z" },
    };
    roundTrips(TeamRelayStatus, status);
    roundTrips(TeamRelayStatus, {
      ...status,
      complianceSession: {
        expiresAt: "2026-12-11T01:00:00Z",
        sessionId: "s1",
        officerPersonId: "p1",
        pubkey: ALICE,
        clientSessionId: "client-session-0001",
      },
    });
  });
});

describe("forwarded messages", () => {
  const quote = "↪ Forwarded from Alice in #launch\n> ship it";

  it("splits the forwarder's comment from the quote older clients read, and edits only it", () => {
    expect(teamRelayForwardComment(`fyi\n\n${quote}`)).toBe("fyi");
    expect(teamRelayForwardComment(quote)).toBe("");
    // A quote of a quote's header is a "> " line, never the real one.
    expect(teamRelayForwardComment(`see\n\n${quote}\n> ↪ Forwarded from Bob`)).toBe("see");
    expect(teamRelayForwardComment("plain ↪ Forwarded from nobody")).toBe(
      "plain ↪ Forwarded from nobody",
    );
    expect(teamRelayForwardWithComment(`fyi\n\n${quote}`, "for you")).toBe(`for you\n\n${quote}`);
    expect(teamRelayForwardWithComment(`fyi\n\n${quote}`, " ")).toBe(quote);
  });

  it("decodes a forward's snapshot on a message", () => {
    const forwarded = {
      id: PARENT,
      author: BOB,
      createdAt: 1_764_999_000,
      content: "ship it",
      source: { _tag: "channel" as const, name: "launch" },
      origin: "c".repeat(64),
      omittedAttachments: 1,
    };
    expect(decodeMessage({ ...message, forwarded }).forwarded).toEqual(forwarded);
    expect(() =>
      decodeUnknownMessage({
        ...message,
        forwarded: { ...forwarded, source: { _tag: "secret" } },
      }),
    ).toThrow();
  });
});
