import type {
  LanGroupId,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupSnapshot,
  LanGroupStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { type LanGroupViewState } from "../client/reduce";
import {
  clearMessageFocus,
  newMentionOfMe,
  planMentionAlert,
  readMessageFocus,
  requestMessageFocus,
  subscribeMessageFocus,
} from "./mentionAlerts";

const me = "me" as LanGroupMemberId;
const other = "other" as LanGroupMemberId;

const message = (
  seq: number,
  author: LanGroupMemberId,
  mentionsMe: boolean,
  id = `m${seq}`,
): LanGroupMessage => ({
  id: id as LanGroupMessageId,
  seq,
  author: { type: "member", memberId: author },
  text: "hi",
  mentions: mentionsMe ? [{ type: "member", memberId: me }] : [{ type: "group-ai" }],
  replyTo: null,
  card: null,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
});

const view = (messages: LanGroupMessage[], lastSeq: number, readSeq = 0): LanGroupViewState => ({
  connection: "connected",
  removed: false,
  snapshot: {
    group: {
      id: "g",
      name: "group",
      ownerMemberId: other,
      createdAt: "2026-12-04T00:00:00.000Z",
      groupAi: { projectLabel: null, directCommanders: [] },
    },
    me,
    members: [],
    messages,
    tasks: [],
    drafts: [],
    lastSeq,
    readSeq,
    inviteUrl: null,
  } as unknown as LanGroupSnapshot,
});

const upserted = (seq: number, next: LanGroupMessage): LanGroupStreamItem => ({
  type: "event",
  envelope: { seq, event: { type: "message.upserted", message: next } },
});

describe("newMentionOfMe", () => {
  it("returns only new, unread messages from others that @ me", () => {
    const current = view([message(1, other, true)], 4, 2);
    expect(newMentionOfMe(current, upserted(5, message(5, other, true)))?.seq).toBe(5);
    // A replay the snapshot already has.
    expect(newMentionOfMe(current, upserted(4, message(4, other, true)))).toBeNull();
    // An update of a known message, such as a card changing.
    expect(newMentionOfMe(current, upserted(5, message(1, other, true)))).toBeNull();
    expect(newMentionOfMe(current, upserted(5, message(5, me, true)))).toBeNull();
    expect(newMentionOfMe(current, upserted(5, message(5, other, false)))).toBeNull();
    // Already read, e.g. on another device.
    expect(newMentionOfMe(current, upserted(5, message(2, other, true, "late")))).toBeNull();
    expect(newMentionOfMe(current, { type: "snapshot", snapshot: current.snapshot! })).toBeNull();
    expect(
      newMentionOfMe(
        { snapshot: null, connection: "reconnecting", removed: false },
        upserted(5, message(5, other, true)),
      ),
    ).toBeNull();
  });
});

describe("planMentionAlert", () => {
  it("stays quiet on the chat I am looking at and follows the notification settings elsewhere", () => {
    const plan = (
      mode: "off" | "sound" | "notifications" | "notifications-and-sound",
      focused: boolean,
      { inApp = true, viewing = false, permitted = true } = {},
    ) =>
      planMentionAlert({
        mode,
        inAppEnabled: inApp,
        focused,
        viewingThisChat: viewing,
        desktopPermitted: permitted,
      });
    expect(plan("notifications-and-sound", true, { viewing: true })).toEqual({
      sound: false,
      show: null,
    });
    expect(plan("off", true)).toEqual({ sound: false, show: "toast" });
    // In-app notifications off: with notifications off too, only the sidebar mark is left.
    expect(plan("off", true, { inApp: false })).toEqual({ sound: false, show: null });
    expect(plan("sound", true, { inApp: false })).toEqual({ sound: true, show: null });
    expect(plan("notifications-and-sound", false, { viewing: true })).toEqual({
      sound: true,
      show: "desktop",
    });
    expect(plan("sound", false)).toEqual({ sound: true, show: null });
    expect(plan("off", false)).toEqual({ sound: false, show: null });
    expect(plan("notifications", false, { permitted: false })).toEqual({
      sound: false,
      show: null,
    });
  });
});

describe("message focus requests", () => {
  it("hands the newest request to the page once, and forgets it when handled", () => {
    const seen: Array<string | null> = [];
    const stop = subscribeMessageFocus(() => seen.push(readMessageFocus()?.messageId ?? null));
    requestMessageFocus("g" as LanGroupId, "m1" as LanGroupMessageId);
    requestMessageFocus("g" as LanGroupId, "m2" as LanGroupMessageId);
    const request = readMessageFocus()!;
    expect(request.messageId).toBe("m2");
    clearMessageFocus(request.token - 1);
    expect(readMessageFocus()?.messageId).toBe("m2");
    clearMessageFocus(request.token);
    expect(readMessageFocus()).toBeNull();
    stop();
    expect(seen).toEqual(["m1", "m2", null]);
  });
});
