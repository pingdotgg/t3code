import type {
  TeamRelayChatChannel,
  TeamRelayThreadActivityEntry,
  TeamRelayThreadInvite,
} from "@t3tools/contracts/teamRelayChat";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultThreadInviteLevel,
  threadHostOnline,
  threadInviteCardState,
  threadInviteConversationKind,
  threadInviteExpiryOptions,
  threadInviteLevels,
} from "./teamRelayThreadInvites.ts";

const OWNER = "a".repeat(64);
const MAYA = "b".repeat(64);
const MAYA_LAPTOP = "c".repeat(64);
const SAM = "d".repeat(64);
const THREAD = "t3-thread";
const NOW = 1_000;

const invite = (patch: Partial<TeamRelayThreadInvite> = {}): TeamRelayThreadInvite => ({
  inviteId: "invite-123",
  groupId: THREAD,
  level: "comment",
  scope: "conversation",
  invitees: [MAYA, MAYA_LAPTOP],
  expiresAt: NOW + 100,
  title: "Fix login",
  state: "open",
  redemptions: [],
  ...patch,
});

const shared = (patch: Partial<TeamRelayChatChannel> = {}): TeamRelayChatChannel => ({
  groupId: THREAD,
  name: "Fix login",
  kind: "t3_thread",
  member: false,
  members: [],
  level: "comment",
  lastActivityAt: 0,
  ...patch,
});

const stateFor = (
  viewer: ReadonlyArray<string>,
  value: TeamRelayThreadInvite,
  channels: ReadonlyArray<TeamRelayChatChannel> = [],
  now = NOW,
) =>
  threadInviteCardState({
    message: { author: OWNER },
    invite: value,
    mine: new Set(viewer),
    channels,
    now,
  }).kind;

describe("threadInviteCardState", () => {
  it("walks an invitee from open to pending to joined", () => {
    expect(stateFor([MAYA], invite())).toBe("open");
    expect(stateFor([MAYA], invite({ redemptions: [{ pubkey: MAYA, requestedAt: NOW }] }))).toBe(
      "pending",
    );
    expect(stateFor([MAYA], invite(), [shared()])).toBe("joined");
    // Another of Maya's keys counts as Maya.
    expect(stateFor([MAYA_LAPTOP], invite())).toBe("open");
  });

  it("shows the owner, non-invitees, expiry, revocation, removal and deletion", () => {
    expect(stateFor([OWNER], invite())).toBe("owner");
    expect(stateFor([SAM], invite({ scope: "people" }))).toBe("not_invited");
    expect(stateFor([MAYA], invite(), [], NOW + 101)).toBe("expired");
    expect(stateFor([MAYA], invite({ state: "revoked" }))).toBe("revoked");
    // People who joined keep access after a revoke or expiry.
    expect(stateFor([MAYA], invite({ state: "revoked" }), [shared()], NOW + 101)).toBe("joined");
    expect(stateFor([MAYA], invite({ redemptions: [{ pubkey: MAYA, outcome: "removed" }] }))).toBe(
      "removed",
    );
    expect(stateFor([MAYA], invite({ state: "deleted" }))).toBe("deleted");
    expect(stateFor([MAYA], invite(), [shared({ threadDeleted: true })])).toBe("deleted");
  });

  it("lets someone who left join again, and explains a refusal", () => {
    expect(
      stateFor(
        [MAYA],
        invite({ redemptions: [{ pubkey: MAYA, requestedAt: NOW, outcome: "joined" }] }),
      ),
    ).toBe("open");
    expect(
      threadInviteCardState({
        message: { author: OWNER },
        invite: invite({
          redemptions: [{ pubkey: MAYA, requestedAt: NOW, outcome: "refused", reason: "nope" }],
        }),
        mine: new Set([MAYA]),
        channels: [],
        now: NOW,
      }),
    ).toEqual({ kind: "refused", reason: "nope" });
  });
});

describe("invite form choices", () => {
  it("offers three levels and the owner's defaults per conversation", () => {
    expect(threadInviteLevels()).toEqual(["view", "comment", "prompt"]);
    const oneToOne = threadInviteConversationKind({ kind: "dm", members: [OWNER, MAYA] });
    expect(oneToOne).toBe("one_to_one");
    expect(defaultThreadInviteLevel(oneToOne)).toBe("comment");
    expect(defaultThreadInviteLevel("group_dm")).toBe("view");
    expect(
      defaultThreadInviteLevel(threadInviteConversationKind({ kind: "public", members: [] })),
    ).toBe("view");
  });

  it("keeps expiry to 7 days, 24 hours for channel-wide prompts, and no-expiry to 1:1 DMs", () => {
    const day = 24 * 3600;
    expect(
      threadInviteExpiryOptions({ kind: "one_to_one", everyone: true, level: "view" }),
    ).toEqual({ options: [3600, day, 7 * day, null], defaultSeconds: 7 * day });
    expect(threadInviteExpiryOptions({ kind: "channel", everyone: true, level: "prompt" })).toEqual(
      {
        options: [3600, day],
        defaultSeconds: day,
      },
    );
    expect(
      threadInviteExpiryOptions({ kind: "channel", everyone: false, level: "prompt" })
        .defaultSeconds,
    ).toBe(7 * day);
  });
});

describe("threadHostOnline", () => {
  const beat = (createdAt: number, until: number): TeamRelayThreadActivityEntry => ({
    id: `beat-${createdAt}`,
    author: OWNER,
    createdAt,
    activity: { _tag: "host", status: "online", until },
  });

  it("trusts the newest live heartbeat over the overview", () => {
    expect(
      threadHostOnline({ channel: shared({ hostOnline: true }), activity: [], now: NOW }),
    ).toBe(true);
    expect(
      threadHostOnline({
        channel: shared({ hostOnline: true }),
        activity: [beat(1, NOW - 1)],
        now: NOW,
      }),
    ).toBe(false);
    expect(
      threadHostOnline({
        channel: shared({ hostOnline: false }),
        activity: [beat(1, NOW - 1), beat(2, NOW + 60)],
        now: NOW,
      }),
    ).toBe(true);
    expect(
      threadHostOnline({
        channel: shared({ threadDeleted: true }),
        activity: [beat(2, NOW + 60)],
        now: NOW,
      }),
    ).toBe(false);
  });
});
