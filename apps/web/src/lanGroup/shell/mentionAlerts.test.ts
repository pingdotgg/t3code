import type {
  LanGroupDraftId,
  LanGroupId,
  LanGroupMemberId,
  LanGroupMessage,
  LanGroupMessageId,
  LanGroupSnapshot,
  LanGroupStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../i18n/messages";
import { type LanGroupViewState } from "../client/reduce";
import {
  addToBurst,
  clearMessageFocus,
  holdViewedGroup,
  isCatchingUp,
  isViewingGroup,
  messageSnippet,
  newMessageFromOther,
  nextLiveSince,
  planMessageAlert,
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

describe("newMessageFromOther", () => {
  it("returns only new, unread messages from others", () => {
    const current = view([message(1, other, true)], 4, 2);
    expect(newMessageFromOther(current, upserted(5, message(5, other, true)))?.seq).toBe(5);
    expect(newMessageFromOther(current, upserted(5, message(5, other, false)))?.seq).toBe(5);
    // A replay the snapshot already has.
    expect(newMessageFromOther(current, upserted(4, message(4, other, true)))).toBeNull();
    // An update of a known message, such as a card changing.
    expect(newMessageFromOther(current, upserted(5, message(1, other, true)))).toBeNull();
    expect(newMessageFromOther(current, upserted(5, message(5, me, true)))).toBeNull();
    // Already read, e.g. on another device.
    expect(newMessageFromOther(current, upserted(5, message(2, other, true, "late")))).toBeNull();
    expect(
      newMessageFromOther(current, { type: "snapshot", snapshot: current.snapshot! }),
    ).toBeNull();
    expect(
      newMessageFromOther(
        { snapshot: null, connection: "reconnecting", removed: false },
        upserted(5, message(5, other, true)),
      ),
    ).toBeNull();
  });
});

describe("catching up after a reconnect", () => {
  const connected = view([], 4);
  const reconnecting: LanGroupViewState = { ...connected, connection: "reconnecting" };
  const item = upserted(5, message(5, other, false));

  it("treats what arrives while reconnecting or just after as caught up", () => {
    let since = nextLiveSince(null, connected, null, 1_000);
    // Joined a stream that was already live.
    expect(isCatchingUp(since, 1_000)).toBe(false);
    since = nextLiveSince(
      since,
      reconnecting,
      { type: "connection", state: "reconnecting" },
      5_000,
    );
    expect(isCatchingUp(since, 5_000)).toBe(true);
    since = nextLiveSince(since, connected, { type: "connection", state: "connected" }, 6_000);
    // The host replays what was missed right after the link comes back.
    expect(isCatchingUp(nextLiveSince(since, connected, item, 6_500), 6_500)).toBe(true);
    expect(isCatchingUp(nextLiveSince(since, connected, item, 9_500), 9_500)).toBe(false);
  });
});

describe("addToBurst", () => {
  it("counts quick messages as one alert that opens at the first, and starts over after a pause", () => {
    const first = addToBurst(undefined, "m1" as LanGroupMessageId, 0);
    const second = addToBurst(first, "m2" as LanGroupMessageId, 4_000);
    const third = addToBurst(second, "m3" as LanGroupMessageId, 12_000);
    expect(third).toEqual({ count: 3, firstMessageId: "m1", lastAt: 12_000 });
    expect(addToBurst(third, "m4" as LanGroupMessageId, 30_000)).toEqual({
      count: 1,
      firstMessageId: "m4",
      lastAt: 30_000,
    });
  });
});

describe("messageSnippet", () => {
  const with_ = (extra: Partial<LanGroupMessage>) => ({ ...message(1, other, false), ...extra });

  it("reads as plain text, files by kind and name, and cards by what they are", () => {
    expect(
      messageSnippet(
        with_({ text: "## Plan\n- **ship** the [export](https://x.test) `today`" }),
        m,
      ),
    ).toBe("Plan ship the export today");
    expect(messageSnippet(with_({ text: "字".repeat(130) }), m)).toBe(`${"字".repeat(120)}…`);
    expect(
      messageSnippet(
        with_({
          text: "",
          attachments: [
            { id: "a1", name: "shot.png", mimeType: "image/png", bytes: 1 },
            { id: "a2", name: "report.pdf", mimeType: "application/pdf", bytes: 1 },
          ] as unknown as LanGroupMessage["attachments"],
        }),
        m,
      ),
    ).toBe("[Image] shot.png [File] report.pdf");
    expect(
      messageSnippet(
        with_({ text: "", card: { type: "task-draft", draftId: "d" as LanGroupDraftId } }),
        m,
      ),
    ).toBe("Drafted tasks for the group owner to confirm");
  });
});

describe("holdViewedGroup", () => {
  it("keeps the group viewed until every screen holding it lets go", () => {
    const group = "held" as LanGroupId;
    const page = holdViewedGroup(group);
    const chat = holdViewedGroup(group);
    chat();
    chat();
    expect(isViewingGroup(group)).toBe(true);
    page();
    expect(isViewingGroup(group)).toBe(false);
  });
});

describe("planMessageAlert", () => {
  it("stays quiet on the group I am looking at and follows the notification settings elsewhere", () => {
    const plan = (
      mode: "off" | "sound" | "notifications" | "notifications-and-sound",
      focused: boolean,
      { inApp = true, viewing = false, permitted = true } = {},
    ) =>
      planMessageAlert({
        mode,
        inAppEnabled: inApp,
        focused,
        viewingThisGroup: viewing,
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
