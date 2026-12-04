import type {
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyLanGroupStreamItem, EMPTY_LAN_GROUP_VIEW, unreadCounts } from "./reduce";

const me = "me" as LanGroupMemberId;
const other = "other" as LanGroupMemberId;

const message = (seq: number, author: LanGroupMemberId, mentionsMe = false): LanGroupMessage => ({
  id: `m${seq}` as LanGroupMessageId,
  seq,
  author: { type: "member", memberId: author },
  text: `message ${seq}`,
  mentions: mentionsMe ? [{ type: "member", memberId: me }] : [],
  replyTo: null,
  card: null,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
});

const snapshot = (overrides: Partial<LanGroupSnapshot> = {}): LanGroupSnapshot =>
  ({
    group: {
      id: "g",
      name: "group",
      ownerMemberId: me,
      createdAt: "2026-12-04T00:00:00.000Z",
      groupAi: { projectLabel: null, directCommanders: [] },
    },
    me,
    members: [],
    messages: [message(1, other)],
    tasks: [],
    drafts: [],
    lastSeq: 1,
    readSeq: 0,
    inviteUrl: null,
    ...overrides,
  }) as LanGroupSnapshot;

describe("applyLanGroupStreamItem", () => {
  it("applies new events in order and skips ones the snapshot already has", () => {
    let view = applyLanGroupStreamItem(EMPTY_LAN_GROUP_VIEW, {
      type: "snapshot",
      snapshot: snapshot(),
    });
    view = applyLanGroupStreamItem(view, {
      type: "event",
      envelope: { seq: 1, event: { type: "message.upserted", message: message(1, me) } },
    });
    expect(view.snapshot?.messages[0]?.author).toEqual({ type: "member", memberId: other });

    view = applyLanGroupStreamItem(view, {
      type: "event",
      envelope: { seq: 2, event: { type: "message.upserted", message: message(2, other, true) } },
    });
    expect(view.snapshot?.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(view.snapshot?.lastSeq).toBe(2);
  });

  it("marks the view removed and keeps the connection state", () => {
    let view = applyLanGroupStreamItem(EMPTY_LAN_GROUP_VIEW, {
      type: "snapshot",
      snapshot: snapshot(),
    });
    view = applyLanGroupStreamItem(view, { type: "connection", state: "connected" });
    view = applyLanGroupStreamItem(view, {
      type: "event",
      envelope: { seq: 2, event: { type: "you.removed" } },
    });
    expect(view.removed).toBe(true);
    expect(view.connection).toBe("connected");
  });
});

describe("unreadCounts", () => {
  it("counts others' messages after my read position and the ones that @ me", () => {
    const counts = unreadCounts(
      snapshot({
        messages: [message(1, other), message(2, other, true), message(3, me), message(4, other)],
        readSeq: 1,
      }),
    );
    expect(counts).toEqual({ unread: 2, mentions: 1 });
  });
});
