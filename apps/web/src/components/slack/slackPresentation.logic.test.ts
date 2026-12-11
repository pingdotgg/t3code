import {
  SlackChannelId,
  SlackUserId,
  type SlackConversationRef,
  type SlackConversationSummary,
  type SlackMessage,
  type SlackRow,
  SlackTs,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canMarkSlackUnseen,
  filterSlackActivity,
  groupSlackRows,
  mergeSlackMessages,
  newestSlackTs,
  shouldMarkSlackSeen,
  slackConversationRefreshes,
  slackNewMessagesDivider,
  slackPersonInitials,
  slackReadMarker,
  slackRowFaces,
  slackRowPreviewSender,
  slackRowTitle,
  slackTsToIso,
} from "./slackPresentation.logic";

const ts = (value: string) => SlackTs.make(value);
const channelId = SlackChannelId.make("C0123ABC");

const message = (value: string): SlackMessage => ({
  ts: ts(value),
  author: null,
  text: value,
  files: [],
});

const row = (key: string, overrides: Partial<SlackRow> = {}): SlackRow => ({
  key,
  ref: { channelId },
  conversation: { id: channelId, kind: "channel", name: "general" },
  author: null,
  ts: ts("1700000000.000000"),
  preview: key,
  unread: false,
  unreadCount: null,
  readable: true,
  permalink: "https://example.slack.com/archives/C0123ABC",
  ...overrides,
});

describe("filterSlackActivity", () => {
  const mention = row("mention", { reason: "mention" });
  const dm = row("dm", { reason: "dm" });
  const thread = row("thread", { reason: "thread" });
  const none = row("none");
  const rows = [thread, mention, none, dm];

  it("keeps mention, dm and reasonless rows under needs-you, in input order", () => {
    expect(filterSlackActivity(rows, "needs-you")).toEqual([mention, none, dm]);
  });

  it("keeps everything, including thread replies, under all", () => {
    expect(filterSlackActivity(rows, "all")).toEqual(rows);
  });

  it("returns an empty list for no rows", () => {
    expect(filterSlackActivity([], "needs-you")).toEqual([]);
  });
});

describe("groupSlackRows", () => {
  it("splits unread rows from the rest and keeps input order in both", () => {
    const a = row("a", { unread: true });
    const b = row("b");
    const c = row("c", { unread: true });
    const d = row("d");
    expect(groupSlackRows([a, b, c, d])).toEqual({ fresh: [a, c], earlier: [b, d] });
  });

  it("leaves a side empty when every row falls on the other", () => {
    expect(groupSlackRows([row("a")])).toEqual({ fresh: [], earlier: [row("a")] });
    expect(groupSlackRows([])).toEqual({ fresh: [], earlier: [] });
  });
});

describe("slackReadMarker", () => {
  it("takes the later of Slack's last read and the seen ts", () => {
    expect(slackReadMarker({ slackLastReadTs: ts("10.000000"), seenTs: ts("9.000001") })).toBe(
      "10.000000",
    );
    expect(slackReadMarker({ slackLastReadTs: ts("9.000001"), seenTs: ts("10.000000") })).toBe(
      "10.000000",
    );
  });

  it("uses whichever marker exists, and is undefined with neither", () => {
    expect(slackReadMarker({ seenTs: ts("5.000000") })).toBe("5.000000");
    expect(slackReadMarker({ slackLastReadTs: ts("5.000000") })).toBe("5.000000");
    expect(slackReadMarker({})).toBeUndefined();
  });
});

describe("slackNewMessagesDivider", () => {
  const messages = [message("8.000000"), message("9.000001"), message("10.000000")];

  it("compares numerically: 9.000001 is older than 10.000000", () => {
    expect(slackNewMessagesDivider(messages, ts("9.000001"))).toEqual({ index: 2, count: 1 });
  });

  it("places the divider before the first newer message and counts to the end", () => {
    expect(slackNewMessagesDivider(messages, ts("8.000000"))).toEqual({ index: 1, count: 2 });
  });

  it("orders the microseconds within the same second", () => {
    const close = [message("5.000001"), message("5.000002"), message("5.000010")];
    expect(slackNewMessagesDivider(close, ts("5.000002"))).toEqual({ index: 2, count: 1 });
  });

  it("returns null when no message is newer than the marker", () => {
    expect(slackNewMessagesDivider(messages, ts("10.000000"))).toBeNull();
    expect(slackNewMessagesDivider(messages, ts("11.000000"))).toBeNull();
  });

  it("returns null when everything is new, since a divider above the first message says nothing", () => {
    expect(slackNewMessagesDivider(messages, ts("7.999999"))).toBeNull();
  });

  it("returns null without a marker or without messages", () => {
    expect(slackNewMessagesDivider(messages, undefined)).toBeNull();
    expect(slackNewMessagesDivider([], ts("1.000000"))).toBeNull();
  });
});

describe("mergeSlackMessages", () => {
  it("unions pages by ts, oldest first, numerically", () => {
    const older = [message("2.000000"), message("9.000001")];
    const base = [message("9.000001"), message("10.000000")];
    const refreshed = [message("10.000000"), message("11.000000")];
    expect(mergeSlackMessages(base, older, refreshed).map((m) => m.ts)).toEqual([
      "2.000000",
      "9.000001",
      "10.000000",
      "11.000000",
    ]);
  });

  it("keeps the later page's copy of a duplicated ts", () => {
    const stale = { ...message("3.000000"), text: "before edit" };
    const fresh = { ...message("3.000000"), text: "after edit" };
    expect(mergeSlackMessages([stale], [fresh])).toEqual([fresh]);
  });

  it("returns an empty list for no pages or empty pages", () => {
    expect(mergeSlackMessages()).toEqual([]);
    expect(mergeSlackMessages([], [])).toEqual([]);
  });
});

describe("newestSlackTs", () => {
  it("returns the numerically newest ts regardless of order", () => {
    expect(newestSlackTs([message("10.000000"), message("9.000001"), message("9.999999")])).toBe(
      "10.000000",
    );
  });

  it("is undefined for no messages", () => {
    expect(newestSlackTs([])).toBeUndefined();
  });
});

describe("shouldMarkSlackSeen", () => {
  it("is true when the newest ts is past the seen ts, compared numerically", () => {
    expect(shouldMarkSlackSeen({ newestTs: ts("10.000000"), seenTs: ts("9.000001") })).toBe(true);
    expect(shouldMarkSlackSeen({ newestTs: ts("5.000002"), seenTs: ts("5.000001") })).toBe(true);
  });

  it("is false when the newest ts equals or trails the seen ts", () => {
    expect(shouldMarkSlackSeen({ newestTs: ts("9.000001"), seenTs: ts("10.000000") })).toBe(false);
    expect(shouldMarkSlackSeen({ newestTs: ts("10.000000"), seenTs: ts("10.000000") })).toBe(false);
  });

  it("treats an undefined seen ts as nothing seen, and an undefined newest ts as nothing to mark", () => {
    expect(shouldMarkSlackSeen({ newestTs: ts("1.000000"), seenTs: undefined })).toBe(true);
    expect(shouldMarkSlackSeen({ newestTs: undefined, seenTs: ts("1.000000") })).toBe(false);
    expect(shouldMarkSlackSeen({ newestTs: undefined, seenTs: undefined })).toBe(false);
  });
});

describe("canMarkSlackUnseen", () => {
  it("is true only while the newest ts is past Slack's own last read, compared numerically", () => {
    expect(canMarkSlackUnseen({ newestTs: ts("10.000000"), slackLastReadTs: ts("9.000001") })).toBe(
      true,
    );
    expect(canMarkSlackUnseen({ newestTs: ts("9.000001"), slackLastReadTs: ts("10.000000") })).toBe(
      false,
    );
    expect(
      canMarkSlackUnseen({ newestTs: ts("10.000000"), slackLastReadTs: ts("10.000000") }),
    ).toBe(false);
  });

  it("treats an undefined last read as nothing read, and an undefined newest ts as nothing to unmark", () => {
    expect(canMarkSlackUnseen({ newestTs: ts("1.000000"), slackLastReadTs: undefined })).toBe(true);
    expect(canMarkSlackUnseen({ newestTs: undefined, slackLastReadTs: undefined })).toBe(false);
    expect(canMarkSlackUnseen({ newestTs: undefined, slackLastReadTs: ts("1.000000") })).toBe(
      false,
    );
  });
});

describe("slackConversationRefreshes", () => {
  const summary = (kind: SlackConversationSummary["kind"]): SlackConversationSummary => ({
    id: channelId,
    kind,
    name: null,
  });
  const wholeConversation: SlackConversationRef = { channelId };
  const inThread: SlackConversationRef = { channelId, threadTs: ts("1.000000") };

  it("is true for a whole channel or private channel", () => {
    expect(slackConversationRefreshes(summary("channel"), wholeConversation)).toBe(true);
    expect(slackConversationRefreshes(summary("private-channel"), wholeConversation)).toBe(true);
  });

  it("is false for direct messages and group messages", () => {
    expect(slackConversationRefreshes(summary("dm"), wholeConversation)).toBe(false);
    expect(slackConversationRefreshes(summary("group-dm"), wholeConversation)).toBe(false);
  });

  it("is false for a thread, even inside a channel", () => {
    expect(slackConversationRefreshes(summary("channel"), inThread)).toBe(false);
    expect(slackConversationRefreshes(summary("private-channel"), inThread)).toBe(false);
  });
});

describe("slackTsToIso", () => {
  it("converts seconds since the epoch to an ISO string", () => {
    expect(slackTsToIso(ts("0.000000"))).toBe("1970-01-01T00:00:00.000Z");
    expect(slackTsToIso(ts("1700000000.000000"))).toBe("2023-11-14T22:13:20.000Z");
  });

  it("keeps the fraction to the millisecond", () => {
    expect(slackTsToIso(ts("1700000000.250000"))).toBe("2023-11-14T22:13:20.250Z");
  });
});

describe("slackPersonInitials", () => {
  it("takes the first letters of the first two words, uppercased", () => {
    expect(slackPersonInitials("Ada Lovelace")).toBe("AL");
    expect(slackPersonInitials("grace brewster hopper")).toBe("GB");
  });

  it("takes up to two letters from a single word", () => {
    expect(slackPersonInitials("Madonna")).toBe("MA");
    expect(slackPersonInitials("x")).toBe("X");
  });

  it("returns ? for null, empty and blank names", () => {
    expect(slackPersonInitials(null)).toBe("?");
    expect(slackPersonInitials("")).toBe("?");
    expect(slackPersonInitials("   ")).toBe("?");
  });
});

describe("slack row presentation", () => {
  const viewer = "U0000000009";
  const rowOf = (
    kind: SlackConversationSummary["kind"],
    name: string | null,
    author: SlackRow["author"],
  ): SlackRow => ({
    key: "k",
    ref: { channelId },
    conversation: { id: channelId, kind, name },
    author,
    ts: ts("1700000000.000100"),
    preview: "hello",
    unread: false,
    unreadCount: null,
    readable: true,
    permalink: "",
  });
  const priya = { id: SlackUserId.make("U0000000001"), name: "Priya Raman", isBot: false };
  const me = { id: SlackUserId.make(viewer), name: "Biruk", isBot: false };

  describe("slackRowTitle", () => {
    it("names a channel with a hash, falling back to its id", () => {
      expect(slackRowTitle(rowOf("channel", "deploys", priya), viewer)).toBe("#deploys");
      expect(slackRowTitle(rowOf("private-channel", null, priya), viewer)).toBe("#C0123ABC");
    });

    it("names a DM after its author, and after the conversation when the author is the viewer", () => {
      expect(slackRowTitle(rowOf("dm", "Priya Raman", priya), viewer)).toBe("Priya Raman");
      expect(slackRowTitle(rowOf("dm", "Priya Raman", me), viewer)).toBe("Priya Raman");
      expect(slackRowTitle(rowOf("dm", null, me), viewer)).toBeNull();
      expect(slackRowTitle(rowOf("dm", null, null), viewer)).toBeNull();
    });

    it("treats the author as someone else while the viewer is unknown", () => {
      expect(slackRowTitle(rowOf("dm", null, me), undefined)).toBe("Biruk");
    });

    it("names a group DM after the conversation only", () => {
      expect(slackRowTitle(rowOf("group-dm", "Priya, Theo", priya), viewer)).toBe("Priya, Theo");
      expect(slackRowTitle(rowOf("group-dm", null, priya), viewer)).toBeNull();
    });
  });

  describe("slackRowPreviewSender", () => {
    it("says You for the viewer's own message in every kind of conversation", () => {
      for (const kind of ["dm", "group-dm", "channel"] as const) {
        expect(slackRowPreviewSender(rowOf(kind, null, me), viewer)).toEqual({ kind: "you" });
      }
    });

    it("gives the first name of another author outside a DM, and none inside one", () => {
      expect(slackRowPreviewSender(rowOf("group-dm", "x", priya), viewer)).toEqual({
        kind: "person",
        name: "Priya",
      });
      expect(slackRowPreviewSender(rowOf("channel", "x", priya), viewer)).toEqual({
        kind: "person",
        name: "Priya",
      });
      expect(slackRowPreviewSender(rowOf("dm", null, priya), viewer)).toBeNull();
    });

    it("gives no sender for an unnamed or missing author", () => {
      expect(slackRowPreviewSender(rowOf("group-dm", "x", null), viewer)).toBeNull();
      expect(
        slackRowPreviewSender(rowOf("group-dm", "x", { name: "  ", isBot: false }), viewer),
      ).toBeNull();
    });

    it("does not call anyone You while the viewer is unknown", () => {
      expect(slackRowPreviewSender(rowOf("dm", null, me), undefined)).toBeNull();
    });
  });

  describe("slackRowFaces", () => {
    const photo = { ...priya, avatarUrl: "https://avatars.slack-edge.com/p_72.png" };

    it("gives a channel no face", () => {
      expect(slackRowFaces(rowOf("channel", "deploys", photo), viewer)).toBeNull();
      expect(slackRowFaces(rowOf("private-channel", "deploys", photo), viewer)).toBeNull();
    });

    it("shows the other person's photo in a DM", () => {
      expect(slackRowFaces(rowOf("dm", null, photo), viewer)).toEqual([
        { key: "U0000000001", name: "Priya Raman", imageUrl: photo.avatarUrl },
      ]);
    });

    it("shows the conversation's name, without the viewer's photo, when the viewer wrote last", () => {
      expect(
        slackRowFaces(rowOf("dm", "Priya Raman", { ...me, avatarUrl: "https://x/me.png" }), viewer),
      ).toEqual([{ key: "C0123ABC", name: "Priya Raman", imageUrl: undefined }]);
    });

    it("shows two faces for a group DM and a photo only for the member who wrote", () => {
      expect(slackRowFaces(rowOf("group-dm", "Priya, Theo, Sam", photo), viewer)).toEqual([
        { key: "0:Priya", name: "Priya", imageUrl: photo.avatarUrl },
        { key: "1:Theo", name: "Theo", imageUrl: undefined },
      ]);
    });

    it("falls back to the author as the one face of a group DM with no names", () => {
      expect(slackRowFaces(rowOf("group-dm", null, photo), viewer)).toEqual([
        { key: "U0000000001", name: "Priya Raman", imageUrl: photo.avatarUrl },
      ]);
      expect(slackRowFaces(rowOf("group-dm", " , ", null), viewer)).toEqual([
        { key: "author", name: null, imageUrl: undefined },
      ]);
    });
  });
});
