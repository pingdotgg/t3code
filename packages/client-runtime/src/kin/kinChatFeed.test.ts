// @effect-diagnostics globalDate:off - Fixtures build ISO times relative to a fixed clock.
import type {
  EnvironmentId,
  KinMessage,
  KinPersonId,
  KinPresence,
  KinWidget,
} from "@t3tools/contracts";
import { KinMemberId, KinWakeupId, KinWidgetId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KIN_FIXTURE_AGENT,
  KIN_FIXTURE_CHAT_ID,
  KIN_FIXTURE_OWNER,
  KIN_FIXTURE_QA,
  makeKinFixtureMessages,
  readKinFixtureHistory,
} from "./kinChatFixtures.ts";
import {
  buildKinFeedRows,
  initialKinPaging,
  KIN_HISTORY_PAGE_SIZE,
  kinActivePaging,
  kinChatScreenState,
  kinChatStatusLine,
  kinDayLabel,
  kinBodyMarkdown,
  kinDocMarkdown,
  kinImageSource,
  kinImageText,
  kinLinkToOpen,
  kinEarlierPage,
  kinMessageLabel,
  kinMessageLinks,
  kinNoteMarkdown,
  kinNoteParts,
  kinFoldDecision,
  kinFoldTalk,
  kinMarkReadRearms,
  kinRowSeq,
  kinSeqToMarkRead,
  kinUnreadToMark,
  kinNewLineSeq,
  kinNextNewLineHold,
  kinOwnReadSeq,
  kinUnseenCount,
  latestKinSeq,
  mergeKinFeed,
  type KinFeedRow,
  type KinFeedViewer,
} from "./kinChatFeed.ts";
import { kinChatFeedRows } from "./kinChatScreen.ts";
import type { KinHost } from "./kinHost.ts";
import { KIN_SLOW_START_AFTER_MS, kinPresenceLine, kinPresenceNeedsClock } from "./kinLive.ts";
import { kinMessageLayout, kinPageHead, kinPageView } from "./kinMessagePage.ts";
import { kinReplyButtons } from "./kinReplyButtons.ts";
import { kinSentences } from "./kinScreenState.ts";
import {
  applyKinChatEvent,
  applyKinChatHistory,
  emptyKinChat,
  type KinChatState,
} from "./kinInboxModel.ts";

const all = makeKinFixtureMessages(500);
const viewer: KinFeedViewer = {
  personId: KIN_FIXTURE_OWNER,
  agentNames: new Map([[KIN_FIXTURE_AGENT, "Tech lead"]]),
};
const feed = (messages: ReadonlyArray<KinMessage>): KinChatState => ({
  ...emptyKinChat,
  messages,
});
const ownMessage = (seq: number) => all.find((m) => m.seq === seq && m.author._tag === "human")!;
const agentMessage = (seq: number, overrides: Partial<KinMessage> = {}) =>
  ({ ...all[1]!, messageId: `m${seq}`, seq, ...overrides }) as KinMessage;

describe("paging", () => {
  it("loads earlier pages of 50 until the first message, keeping every seq once", () => {
    const live = feed(all.slice(-KIN_HISTORY_PAGE_SIZE));
    let earlier = emptyKinChat;
    let exhausted = false;
    const pageSizes: number[] = [];
    for (;;) {
      const merged = mergeKinFeed(live, earlier);
      const request = kinEarlierPage(KIN_FIXTURE_CHAT_ID, merged.messages, exhausted, 0);
      if (request === null) break;
      expect(request.beforeSeq).toBe(merged.messages[0]!.seq);
      const page = readKinFixtureHistory(all, request);
      pageSizes.push(page.messages.length);
      earlier = applyKinChatHistory(earlier, page);
      exhausted = !page.hasMore;
    }
    expect(pageSizes).toEqual(Array.from({ length: 9 }, () => 50));
    expect(mergeKinFeed(live, earlier).messages.map((m) => m.seq)).toEqual(all.map((m) => m.seq));
  });

  it("stops when the server says there is nothing older, even above seq 1", () => {
    expect(kinEarlierPage(KIN_FIXTURE_CHAT_ID, all.slice(10), true, 0)).toBeNull();
    expect(kinEarlierPage(KIN_FIXTURE_CHAT_ID, [], false, 0)).toBeNull();
    // Seqs keep counting through a clear, so the first message after one is the oldest there is.
    expect(kinEarlierPage(KIN_FIXTURE_CHAT_ID, all.slice(10), false, 10)).toBeNull();
    expect(kinEarlierPage(KIN_FIXTURE_CHAT_ID, all.slice(11), false, 10)?.beforeSeq).toBe(
      all[11]!.seq,
    );
  });

  it("prefers the stream's copy of a message an earlier page also holds", () => {
    const edited = { ...all[449]!, body: "edited live" };
    const merged = mergeKinFeed(feed([edited, ...all.slice(450)]), feed(all.slice(400, 450)));
    expect(merged.messages.find((m) => m.seq === 450)?.body).toBe("edited live");
    expect(merged.messages).toHaveLength(100);
  });

  it("drops earlier pages once a reset replaces the stream's feed, so no hole opens", () => {
    const live = feed(all.slice(-KIN_HISTORY_PAGE_SIZE));
    const page = readKinFixtureHistory(
      all,
      kinEarlierPage(KIN_FIXTURE_CHAT_ID, live.messages, false, 0)!,
    );
    const paging = {
      ...initialKinPaging,
      earlier: applyKinChatHistory(emptyKinChat, page),
      anchorSeq: live.messages[0]!.seq,
    };
    expect(kinActivePaging(paging, live)).toBe(paging);
    // The stream reaching further back keeps them.
    expect(kinActivePaging(paging, feed(all.slice(-60)))).toBe(paging);
    // Reset: the stream emptied its feed and waits for the latest page.
    expect(kinActivePaging(paging, { ...emptyKinChat, needsHistoryReload: true })).toBe(
      initialKinPaging,
    );
    // The reloaded latest page starts past where the earlier pages were read.
    const reloaded = feed(all.slice(-10));
    expect(kinActivePaging(paging, reloaded)).toBe(initialKinPaging);
    expect(kinEarlierPage(KIN_FIXTURE_CHAT_ID, reloaded.messages, false, 0)?.beforeSeq).toBe(491);
  });
});

// The stream merge keeps the highest revision too: `kinInboxModel.test.ts`.
describe("in-place widget updates", () => {
  const atRevision = (revision: number, status: string) =>
    ({
      widgetId: "w1",
      messageId: "m1",
      type: "task",
      revision,
      state: { status },
    }) as unknown as KinWidget;
  const withWidget = (state: KinChatState, widget: KinWidget): KinChatState => ({
    ...state,
    widgets: [widget],
  });
  const status = (state: KinChatState) => {
    expect(state.widgets).toHaveLength(1);
    return (state.widgets[0]!.state as { status: string }).status;
  };

  it("an earlier page's older copy never overwrites the stream's, and a newer one wins", () => {
    const live = withWidget(emptyKinChat, atRevision(3, "done"));
    expect(status(mergeKinFeed(live, withWidget(emptyKinChat, atRevision(2, "working"))))).toBe(
      "done",
    );
    expect(status(mergeKinFeed(live, withWidget(emptyKinChat, atRevision(4, "failed"))))).toBe(
      "failed",
    );
  });

  it("after a reset, a page read before it can't bring back a stale revision", () => {
    const earlier = withWidget(emptyKinChat, atRevision(2, "working"));
    let live = withWidget(emptyKinChat, atRevision(3, "done"));
    live = applyKinChatEvent(live, { _tag: "reset", lastSeq: 400 });
    live = applyKinChatHistory(live, {
      messages: [],
      widgets: [atRevision(3, "done")],
      hasMore: true,
    });
    expect(status(mergeKinFeed(live, earlier))).toBe("done");
  });
});
const localIso = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute).toISOString();

// Days are covered on their own below; these cases read the rows within one day.
const messageRows = (...args: Parameters<typeof buildKinFeedRows>) =>
  buildKinFeedRows(...args).filter((row) => row.type !== "day");

describe("rows", () => {
  it("folds a run of agent messages into one line after the message before it", () => {
    // Seqs 22-24 of the fixture are one three-message floor run.
    const rows = messageRows(all.slice(19, 26), viewer, new Set());
    expect(rows.map((row) => row.type)).toEqual([
      "message",
      "message",
      "fold",
      "message",
      "message",
    ]);
    const fold = rows[2]!;
    expect(fold).toMatchObject({
      count: 3,
      decision: "Settled on a fixed timeout.",
      expanded: false,
      discussionId: null,
      open: false,
    });
    expect(fold.type === "fold" && fold.authors).toEqual(["Tech lead", "Agent"]);
    expect(fold.type === "fold" && [kinFoldTalk(fold), kinFoldDecision(fold)]).toEqual([
      "Tech lead and Agent talked it over",
      "Settled on a fixed timeout.",
    ]);
    expect(fold.key).toBe("fold:run-0");
    // On screen, a folded run counts as seen through its last message.
    expect(kinRowSeq(fold)).toBe(24);
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])("a Team-room discussion's fold is still going while its host says so (%s)", (said, open) => {
    const messages = all.slice(19, 26).map((m) =>
      m.floorRunId === "run-0"
        ? {
            ...m,
            discussionId: "TD-1" as KinMessage["discussionId"],
            ...(said === undefined ? {} : { discussionOpen: m.seq === 24 ? said : true }),
          }
        : m,
    );
    expect(messageRows(messages, viewer, new Set())[2]).toMatchObject({
      type: "fold",
      discussionId: "TD-1",
      open,
    });
  });

  it("keeps the Team-room card with its own reply inside the discussion fold", () => {
    const discussionId = "TD-1" as NonNullable<KinMessage["discussionId"]>;
    const discussion = { floorRunId: `team:${discussionId}`, discussionId };
    const sourceWakeupId = KinWakeupId.make("standup-ask");
    const person = { ...ownMessage(1), body: "Work out Monday's standup with the team." };
    const card = agentMessage(2, {
      floorRunId: "6379903d-38e8-455d-8100-f0b1e845a6f9",
      sourceWakeupId,
      body: "",
      widgetId: KinWidgetId.make("choice"),
    });
    const reply = agentMessage(3, {
      ...discussion,
      sourceWakeupId,
      body: "Monday's agenda is written. Pick a time for standup.",
    });
    const peer = agentMessage(4, {
      ...discussion,
      sourceWakeupId: KinWakeupId.make("finance-answer"),
      author: { ...reply.author, agentId: KIN_FIXTURE_QA } as KinMessage["author"],
      body: "The Orbit Dental Care invoice is ready for review.",
    });
    const closing = agentMessage(5, {
      ...discussion,
      sourceWakeupId: KinWakeupId.make("standup-close"),
      intent: "decision",
      body: "Calling it for Monday.",
    });
    const order = (messages: ReadonlyArray<KinMessage>, closed = false) =>
      messageRows(
        messages,
        viewer,
        closed ? new Set([discussion.floorRunId]) : new Set(),
        new Date(person.createdAt),
        [],
        true,
      ).map((row) => row.key);
    const rows = [person, card, reply, peer, closing];
    const fold = `fold:${discussion.floorRunId}`;
    expect([
      order(rows, true),
      order(rows),
      order([person, card, { ...peer, sourceWakeupId }, reply, closing]),
      order([person, card, { ...reply, floorRunId: "unrelated" }, peer, closing]),
    ]).toEqual([
      [person.messageId, fold],
      [person.messageId, fold, reply.messageId, card.messageId, peer.messageId, closing.messageId],
      [person.messageId, card.messageId, fold, peer.messageId, reply.messageId, closing.messageId],
      [person.messageId, card.messageId, reply.messageId, fold, peer.messageId, closing.messageId],
    ]);
  });

  it("keeps a deleted agent message inside its run's fold", () => {
    const messages = all
      .slice(19, 26)
      .map((m) => (m.seq === 23 ? { ...m, status: "deleted" as const } : m));
    const rows = messageRows(messages, viewer, new Set());
    expect(rows.map((row) => row.type)).toEqual([
      "message",
      "message",
      "fold",
      "message",
      "message",
    ]);
    expect(rows[2]).toMatchObject({ count: 3 });
  });

  it("reuses unchanged rows when a message arrives", () => {
    const messages = all.slice(0, 20);
    const before = buildKinFeedRows(messages, viewer, new Set());
    const after = buildKinFeedRows([...messages, all[20]!], viewer, new Set());
    expect(after).toHaveLength(before.length + 1);
    before.forEach((row, index) => expect(after[index]).toBe(row));
  });

  it("lists an expanded run's messages right after its fold line", () => {
    const rows = messageRows(all.slice(19, 26), viewer, new Set(["run-0"]));
    expect(rows.map((row) => (row.type === "message" ? row.message.seq : row.type))).toEqual([
      20,
      21,
      "fold",
      22,
      23,
      24,
      25,
      26,
    ]);
  });

  it("does not fold a single run message or a run broken by another author", () => {
    const run = { floorRunId: "r" };
    const rows = messageRows(
      [agentMessage(1, run), ownMessage(3), agentMessage(4, run)],
      viewer,
      new Set(),
    );
    expect(rows.every((row) => row.type === "message")).toBe(true);
  });

  it("shows the author line once per stretch of one author, never on own messages", () => {
    const rows = messageRows(
      [ownMessage(1), agentMessage(2), agentMessage(3), ownMessage(5), agentMessage(6)],
      viewer,
      new Set(),
    );
    expect(
      rows.map((row) => row.type === "message" && [row.own, row.showAuthor, row.continues]),
    ).toEqual([
      [true, false, false],
      [false, true, false],
      [false, false, true],
      [true, false, false],
      [false, true, false],
    ]);
    // In a group a teammate's line carries their name once the members are known.
    const teammate = {
      ...ownMessage(1),
      author: { ...ownMessage(1).author, personId: "ravi", memberId: "m-ravi" },
      authorRole: "member",
    } as KinMessage;
    const label = (names?: ReadonlyMap<string, string>) =>
      messageRows(
        [teammate],
        names === undefined ? viewer : { ...viewer, memberNames: names },
        new Set(),
      ).map((row) => row.type === "message" && row.authorLabel);
    expect(label()).toEqual(["Member"]);
    expect(label(new Map([["m-ravi", "Ravi"]]))).toEqual(["Ravi"]);
  });

  it("shows a card tap as the button's label and its card's title, never its JSON, card or a choice it answered", () => {
    const tap = (messageId: string, body: string) =>
      ({
        ...all.find((m) => m.author._tag === "human")!,
        messageId,
        kind: "widget_action",
        widgetId: "choice:card",
        body,
      }) as KinMessage;
    const rows = messageRows(
      [
        tap("choice", JSON.stringify({ actionId: "choose", text: 'Chose "Ship it" on "Ship?"' })),
        tap(
          "statement",
          JSON.stringify({
            widgetId: "kin-statement:st_1:abc",
            actionId: "confirm",
            text: 'Tapped "Confirm" on statement st_1. Recorded 1 payment on invoices.',
          }),
        ),
        tap("ask", JSON.stringify({ actionId: "submit", ask: true, answer: "Monday" })),
        tap("ship", JSON.stringify({ text: 'Chose "Ship it" on "Ship?"' })),
        tap(
          "reminder",
          JSON.stringify({ text: 'Tapped "Done" on the reminder "Say "hi" to Sam"' }),
        ),
        tap("no-text", '{"actionId":"start_now"}'),
        tap("not-json", "{broken"),
      ],
      viewer,
      new Set(),
    );
    expect(rows.map((row) => row.type === "message" && row.message.body)).toEqual([
      "Ship it · Ship?",
      'Done · Say "hi" to Sam',
      "Start now",
      "Tapped a button",
    ]);
    expect(rows.every((row) => row.type === "message" && row.message.widgetId === null)).toBe(true);
  });

  it("hides dismissed suggestions and draws system messages as their own rows", () => {
    const rows = messageRows(
      [
        agentMessage(1),
        agentMessage(2, { status: "dismissed" }),
        agentMessage(3, { kind: "system", author: { _tag: "system" } }),
        agentMessage(4),
        agentMessage(5, {
          kind: "system",
          author: { _tag: "system" },
          widgetId: "memory-changes:w1" as KinMessage["widgetId"],
        }),
        // Bills added from Money: their files ride on the card's message for who may open
        // them, and show in the card's review list, not in the chat.
        agentMessage(7, {
          kind: "system",
          author: { _tag: "system" },
          widgetId: "bills:b-1" as KinMessage["widgetId"],
          body: "8 bills: 8 read.",
          attachments: [
            { type: "image", id: "bill-1", name: "b1.jpg", mimeType: "image/jpeg", sizeBytes: 9 },
          ],
        }),
        agentMessage(6, {
          kind: "system",
          author: { _tag: "system" },
          body: "Screenshots from Test PR 7",
          attachments: [
            {
              type: "image",
              id: "kin-chat-shot-png",
              name: "01-home.png",
              mimeType: "image/png",
              sizeBytes: 11,
            },
          ],
        }),
      ],
      viewer,
      new Set(),
    );
    expect(rows.map((row) => row.type === "message" && row.showAuthor)).toEqual([
      true,
      false,
      true,
      true,
      false,
      false,
    ]);
    expect(rows[1]!.type).toBe("system");
    // A host card is a system message with a widget; it draws as its card, not a line.
    expect(rows[3]).toMatchObject({
      type: "message",
      message: { widgetId: "memory-changes:w1", body: "" },
    });
    expect(rows[4]).toMatchObject({
      type: "message",
      message: { widgetId: "bills:b-1", body: "", attachments: [] },
    });
    // A worker's screenshots draw as a message with its words and the images.
    expect(rows[5]).toMatchObject({
      type: "message",
      message: { body: "Screenshots from Test PR 7", attachments: [{ name: "01-home.png" }] },
    });
  });

  it("a hand-off row already in the cache is not drawn", () => {
    const handoff = (seq: number, messageId: string, overrides: Partial<KinMessage> = {}) =>
      agentMessage(seq, {
        messageId: messageId as KinMessage["messageId"],
        kind: "system",
        author: { _tag: "system" },
        relay: { kind: "sent_by", agentId: KIN_FIXTURE_AGENT },
        ...overrides,
      });
    const rows = messageRows(
      [
        agentMessage(1),
        handoff(2, "kin-handoff:a1"),
        handoff(3, "kin-handoff-back:a1", {
          relay: { kind: "reply_from", agentId: KIN_FIXTURE_AGENT },
        }),
        handoff(4, "kin-handoff:b2", { relay: undefined }),
        handoff(5, "kin-handoff:c3", {
          relay: {
            kind: "sent_by",
            agentId: KIN_FIXTURE_AGENT,
            personId: "zoya" as KinPersonId,
            personName: "Zoya",
          },
        }),
        handoff(6, "kin-handoff:d4", { discussionId: "d-1" as KinMessage["discussionId"] }),
      ],
      viewer,
      new Set(),
    );
    expect(rows.flatMap((row) => ("message" in row ? [row.message.messageId] : []))).toEqual([
      "m1",
      "kin-handoff:c3",
      "kin-handoff:d4",
    ]);
  });

  it("draws Kin's morning page as a page under the greeting, never as a notice line", () => {
    const page = agentMessage(3, {
      kind: "system",
      author: { _tag: "system" },
      form: "brief",
      createdAt: localIso(2, 8),
      body: "Clients:\n- Follow-ups today: 1.\n- Corran rollout for Corran Tiles has no next step.",
    });
    const rows = messageRows([agentMessage(1), page], viewer, new Set());
    const row = rows.find((one) => "message" in one && one.message.seq === 3);
    expect(row).toMatchObject({ type: "message", authorLabel: "Avalon Flow" });
    expect(kinMessageLayout(page)).toBe("page");
    expect(kinPageHead(page, "Zoya")?.greeting).toBe("Good morning, Zoya");
    expect(kinPageView(page.body, true).sections.map((section) => section.title)).toEqual([
      "Clients",
    ]);
  });

  it("draws one agent's words in another's chat by who sent or answered them, and opens Team-room runs", () => {
    const system = { kind: "system" as const, author: { _tag: "system" as const } };
    const rows = messageRows(
      [
        agentMessage(1, {
          ...system,
          body: "Keep both **Pristine** runs?\nMeera wants the March one.",
          relay: {
            kind: "sent_by",
            agentId: KIN_FIXTURE_AGENT,
            afterReading: "mail from lena@brightwell.example: New bank details",
          },
        }),
        agentMessage(2, {
          ...system,
          body: "Kept the March run\nDone: Pristine runs (changed)",
          relay: { kind: "reply_from", agentId: KIN_FIXTURE_AGENT },
          discussionId: "TD-1" as KinMessage["discussionId"],
        }),
        agentMessage(3, {
          ...system,
          body: "## Cash\n\n- Runway is 14 months.\n- Dev's hire fits.\n\nNothing else moves.",
          relay: { kind: "reply_from", agentId: KIN_FIXTURE_AGENT },
        }),
        agentMessage(4, {
          ...system,
          body: "Runway is 14 months.\n\nShould I hold Dev's hire?",
          relay: { kind: "reply_from", agentId: KIN_FIXTURE_AGENT },
        }),
        agentMessage(5, {
          ...system,
          body: 'Spend by month.\n```kin_chart\n{"type":"bar"}\n```',
          relay: { kind: "reply_from", agentId: KIN_FIXTURE_AGENT },
        }),
      ],
      viewer,
      new Set(),
    ).filter((row) => row.type === "relay");
    // Both directions fold to their first line; a reply ending on a question or holding a figure
    // stays open, so nothing to answer or look at hides behind the fold.
    expect(rows).toMatchObject([
      {
        relay: "sent_by",
        agentLabel: "Tech lead",
        discussionId: null,
        summary: "Keep both Pristine runs?",
        afterReading: "Sent after reading: mail from lena@brightwell.example: New bank details",
      },
      {
        relay: "reply_from",
        agentLabel: "Tech lead",
        discussionId: "TD-1",
        summary: "Kept the March run.",
      },
      { relay: "reply_from", summary: "Cash." },
      { relay: "reply_from", summary: null },
      { relay: "reply_from", summary: null },
    ]);
    expect(rows.filter((row) => "afterReading" in row)).toHaveLength(1);
    // A person's words the agent passed on read as theirs, carried by the agent.
    const passed = messageRows(
      [
        agentMessage(3, {
          body: 'Zoya Sheikh asked Chief of staff:\n"Can the copy move a week?"',
          relay: {
            kind: "sent_by",
            agentId: KIN_FIXTURE_AGENT,
            personId: "zoya" as KinPersonId,
            personName: "Zoya Sheikh",
          },
        }),
        agentMessage(4, {
          body: "Rhea says yes.",
          relay: {
            kind: "sent_by",
            agentId: KIN_FIXTURE_AGENT,
            personId: "rhea" as KinPersonId,
            afterReading: "the web page brightwell.example",
          },
        }),
      ],
      viewer,
      new Set(),
    );
    expect(passed).toMatchObject([
      {
        type: "relay",
        relay: "sent_by",
        agentLabel: "Tech lead",
        personLabel: "Zoya Sheikh",
        text: "Can the copy move a week?",
      },
      {
        type: "relay",
        personLabel: "A teammate",
        text: "Rhea says yes.",
        afterReading: "Sent after reading: the web page brightwell.example",
      },
    ]);
    expect("afterReading" in passed[0]!).toBe(false);
    // In the Team room a discussion is open under its line until the viewer closes it.
    const room = all.slice(19, 26);
    const open = (closed: ReadonlySet<string>) =>
      buildKinFeedRows(room, viewer, closed, new Date(0), [], true).filter(
        (row) => row.type !== "day",
      );
    expect(
      open(new Set()).map((row) => (row.type === "message" ? row.message.seq : row.type)),
    ).toEqual([20, 21, "fold", 22, 23, 24, 25, 26]);
    // Closed, it reads as a run does anywhere else.
    expect(open(new Set(["run-0"])).map((row) => row.key)).toEqual(
      messageRows(room, viewer, new Set(), new Date(0)).map((row) => row.key),
    );
  });

  it("offers to resend the owner's last message on a no-reply notice until the owner writes again", () => {
    const asked = { ...ownMessage(5), body: "Is the deploy green?" };
    const notice = (seq: number, messageId: string) =>
      agentMessage(seq, {
        messageId: messageId as KinMessage["messageId"],
        kind: "system",
        author: { _tag: "system" },
        body: "Tech lead didn't reply. Send your message again to ask again.",
      });
    const systemRows = (messages: ReadonlyArray<KinMessage>) =>
      messageRows(messages, viewer, new Set()).filter((row) => row.type === "system");

    expect(
      systemRows([asked, notice(6, "kin-no-reply:w1"), notice(7, "kin-level-lowered:e1")]),
    ).toMatchObject([
      { text: "Tech lead didn't reply.", retry: "Is the deploy green?" },
      { text: "Tech lead didn't reply. Send your message again to ask again.", retry: null },
    ]);
    expect(
      systemRows([
        asked,
        notice(6, "kin-partway:w1"),
        { ...asked, messageId: "again" as KinMessage["messageId"], seq: 8 },
      ]),
    ).toMatchObject([{ text: "Tech lead didn't reply.", retry: null }]);
    expect(systemRows([notice(6, "kin-no-reply:w1")])).toMatchObject([{ retry: null, open: null }]);
    // A hand-off notice opens the one task or project it names; a list of several opens none.
    const handed = (seq: number, body: string) => ({
      ...notice(seq, `kin-assign-${seq}`),
      body,
    });
    expect(
      systemRows([
        handed(9, "Rhea Kapoor added you to P-2 Invented Orbit retainer."),
        handed(10, "Rhea Kapoor gave you W-7 Invented logo files, due Fri 20 Nov."),
        handed(11, "Rhea Kapoor gave you 2 tasks:\n• W-8 Invented a\n• W-9 Invented b"),
      ]).map((row) => (row.type === "system" ? row.open : undefined)),
    ).toEqual([
      { key: "P-2", kind: "project", label: "Open project" },
      { key: "W-7", kind: "task", label: "Open task" },
      null,
    ]);
    // A picture with no words can't be resent by its words.
    expect(systemRows([{ ...asked, body: "" }, notice(6, "kin-failed:w1")])).toMatchObject([
      { retry: null },
    ]);
    // The host's own retry answering ends "trying again".
    expect(systemRows([asked, notice(6, "kin-retrying:w1"), agentMessage(7)])).toMatchObject([
      { key: "kin-retrying:w1", retry: null },
    ]);
    // The no-agent notice leads with its heading and offers the way to Agents.
    const noAgent = {
      ...notice(6, "kin-no-lead:o1:since:1"),
      body: "No agent is running\n\nNobody is watching for you right now.",
    };
    expect(systemRows([noAgent])).toMatchObject([
      {
        title: "No agent is running",
        text: "Nobody is watching for you right now.",
        openAgents: true,
      },
    ]);
    // Any other notice keeps its whole text and its buttons, however its first paragraph reads.
    expect(
      systemRows([
        { ...notice(6, "kin-level-lowered:e1"), body: "Posted the review\n\nTwo comments." },
      ]),
    ).toMatchObject([{ title: null, text: "Posted the review\n\nTwo comments." }]);
    // An unexpected withheld reply reads as one short line beside Retry.
    const withheld = {
      ...notice(6, "kin-no-reply:w1"),
      body: "Tech lead's reply couldn't be posted: Avalon Flow couldn't post it for a reason it didn't expect, and logged why. Ask again, and if this line comes back, tell whoever looks after Avalon Flow.",
    };
    expect(systemRows([asked, withheld])).toMatchObject([
      { text: "Tech lead's reply didn't arrive.", retry: "Is the deploy green?" },
    ]);
    // Once the host settles it as having worked, the line goes.
    const healed = {
      ...notice(6, "kin-retrying:w1"),
      body: "Tech lead couldn't start: something went wrong. Tried again and it worked.",
    };
    expect(systemRows([asked, healed, agentMessage(7)])).toEqual([]);
    // Giving up replaces the "trying again" lines before it and is the one that offers Retry.
    expect(
      systemRows([
        asked,
        notice(6, "kin-retrying:w1"),
        notice(7, "kin-retrying:w2"),
        notice(8, "kin-failed:w3"),
        agentMessage(9),
      ]),
    ).toMatchObject([{ key: "kin-failed:w3", retry: "Is the deploy green?" }]);
    expect(
      systemRows([asked, notice(6, "kin-no-reply:w1"), notice(7, "kin-no-reply:w2")]),
    ).toMatchObject([{ retry: null }, { retry: "Is the deploy green?" }]);
    // A failed tap's retry is the card's own tap, so no typed message is offered again.
    const tap = (seq: number, body: object) =>
      ({
        ...asked,
        messageId: `tap-${seq}`,
        seq,
        kind: "widget_action",
        body: JSON.stringify(body),
      }) as KinMessage;
    expect(
      systemRows([
        asked,
        tap(6, { text: 'Tapped "Done" on the reminder "Send the Tidewater Freight quote"' }),
        notice(7, "kin-retrying:w1"),
      ]),
    ).toMatchObject([{ retry: null }]);
    expect(
      systemRows([
        asked,
        tap(6, { actionId: "choose", text: 'Chose "Yes" on "Ship?"' }),
        notice(7, "kin-failed:w1"),
      ]),
    ).toMatchObject([{ retry: null }]);
    // A typed message after the tap is the one the failed turn was about.
    expect(
      systemRows([
        tap(4, { text: 'Tapped "Done" on the reminder "Send the quote"' }),
        asked,
        notice(7, "kin-failed:w1"),
      ]),
    ).toMatchObject([{ retry: "Is the deploy green?" }]);
    // The host's retry that only updates a card ("Done.") ends "trying again" too.
    const card = (changeSeq: number) =>
      agentMessage(3, { body: "", widgetId: KinWidgetId.make("deferral:d1"), changeSeq });
    const trying = { ...notice(6, "kin-retrying:w1"), changeSeq: 10 };
    expect(systemRows([card(20), asked, trying])).toMatchObject([{ retry: null }]);
    expect(systemRows([card(4), asked, trying])).toMatchObject([{ retry: "Is the deploy green?" }]);
    // A typed message with files is still resent; the host brings its files back.
    const withFiles = {
      ...asked,
      attachments: [{ id: "a1", name: "quote.pdf", mimeType: "application/pdf", sizeBytes: 10 }],
    } as unknown as KinMessage;
    expect(systemRows([withFiles, notice(6, "kin-failed:w1")])).toMatchObject([
      { retry: "Is the deploy green?" },
    ]);
  });

  it("finds the web addresses in one of Kin's own notes, to open as links", () => {
    expect(
      kinNoteParts(
        "Connect GitHub at https://github.com/settings/apps. Then try again (https://t3.codes).",
      ),
    ).toEqual([
      { text: "Connect GitHub at ", href: null },
      { text: "https://github.com/settings/apps", href: "https://github.com/settings/apps" },
      { text: ". Then try again (", href: null },
      { text: "https://t3.codes", href: "https://t3.codes/" },
      { text: ").", href: null },
    ]);
    expect(kinNoteParts("Tech lead couldn't start. Trying again in a moment.")).toEqual([
      { text: "Tech lead couldn't start. Trying again in a moment.", href: null },
    ]);
    expect(kinNoteMarkdown("Open https://t3.codes/a_b (2 * 3).")).toBe(
      "Open [https://t3\\.codes/a\\_b](https://t3.codes/a_b) \\(2 \\* 3\\)\\.",
    );
    expect(kinNoteMarkdown("Tech lead couldn't start.")).toBeNull();
    // Only web addresses open; a plain-http or other scheme stays words.
    expect(kinNoteParts("See tel:+15550100 or http://intranet.example")).toEqual([
      { text: "See tel:+15550100 or http://intranet.example", href: null },
    ]);
  });

  it("names the card a tap bubble answered", () => {
    const tap = (text: string) =>
      ({
        ...ownMessage(5),
        kind: "widget_action",
        body: JSON.stringify({ text }),
      }) as KinMessage;
    const body = (text: string) =>
      messageRows([tap(text)], viewer, new Set()).map(
        (row) => row.type === "message" && row.message.body,
      );
    expect(body('Tapped "Snooze" on the reminder "Send the Tidewater Freight quote"')).toEqual([
      "Snooze · Send the Tidewater Freight quote",
    ]);
    expect(body('Tapped "Start now" on "Draft the Tidewater Freight brief"')).toEqual([
      "Start now · Draft the Tidewater Freight brief",
    ]);
    // A tap whose words name no card by its title keeps the label alone.
    expect(body('Tapped "Approve" on Rhea\'s posts')).toEqual(["Approve"]);
  });

  it("starts each local day and each quiet gap with a divider, restarting author lines", () => {
    const rows = buildKinFeedRows(
      [
        agentMessage(1, { createdAt: localIso(7, 21) }),
        agentMessage(2, { createdAt: localIso(7, 21, 29) }),
        agentMessage(3, { createdAt: localIso(8, 9) }),
        { ...ownMessage(5), createdAt: localIso(8, 9, 20) },
        // Thirty minutes after the last message, so a time divider starts it.
        agentMessage(6, { createdAt: localIso(8, 9, 50) }),
      ],
      viewer,
      new Set(),
    );
    expect(
      rows.map((row) =>
        row.type === "day"
          ? row.key.replace(/^time:.*/, "time")
          : row.type === "message"
            ? row.showAuthor
            : row.type,
      ),
    ).toEqual(["day:2026-11-07", true, false, "day:2026-11-08", true, false, "time", true]);
  });

  it("labels a divider with its day and time, relabelled when the local day changes", () => {
    const at = localIso(8, 9, 5);
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(
      new Date(at),
    );
    const messages = [agentMessage(1, { createdAt: at })];
    const dayOf = (now: Date) => buildKinFeedRows(messages, viewer, new Set(), now)[0];
    const today = dayOf(new Date(2026, 10, 8, 12));
    expect(dayOf(new Date(2026, 10, 8, 23))).toBe(today);
    expect(today).toMatchObject({ key: "day:2026-11-08", label: `Today ${time}` });
    expect(dayOf(new Date(2026, 10, 9, 0))).toMatchObject({
      key: "day:2026-11-08",
      label: `Yesterday ${time}`,
    });
  });

  it("puts a fold under the day its run starts on", () => {
    const run = { floorRunId: "r" };
    const qa = {
      ...all[1]!.author,
      agentId: KIN_FIXTURE_QA,
      memberId: "member-qa",
    } as KinMessage["author"];
    const rows = buildKinFeedRows(
      [
        agentMessage(1, { createdAt: localIso(7, 9) }),
        agentMessage(2, { ...run, createdAt: localIso(8, 9) }),
        agentMessage(3, { ...run, author: qa, createdAt: localIso(8, 10) }),
      ],
      viewer,
      new Set(),
    );
    expect(rows.map((row) => row.type)).toEqual(["day", "message", "day", "fold"]);
  });
});

describe("streaming replies", () => {
  const reply = (seq: number, draftId: string, body: string) =>
    agentMessage(seq, { floorRunId: "r", clientMessageId: `reply:${draftId}`, body });
  // The fixture's clock, not a local one, so no time zone puts a gap before the message.
  const draft = (seq: number, draftId: string, text: string) => ({
    draftId,
    agentId: KIN_FIXTURE_AGENT,
    text,
    startedAt: agentMessage(seq).createdAt,
  });
  const streamingAt = new Date(Date.parse(agentMessage(3).createdAt) + 60_000);
  const shape = (rows: ReadonlyArray<KinFeedRow>) =>
    rows.map((row) =>
      row.type === "message" || row.type === "draft" ? [row.key, row.showAuthor] : row.type,
    );

  it("shows one agent's messages from a run as grouped bubbles, not a fold", () => {
    const rows = messageRows(
      [ownMessage(1), reply(2, "a", "First."), reply(3, "b", "Second.")],
      viewer,
      new Set(),
    );
    expect(shape(rows)).toEqual([
      ["fixture-1", false],
      ["reply:a", true],
      ["reply:b", false],
    ]);
  });

  it("puts Tidewater Freight's reply before its cards while streaming and after reload", () => {
    const sourceWakeupId = KinWakeupId.make("tidewater-turn");
    const card = (seq: number, type: string) => ({
      ...agentMessage(seq, { body: "", widgetId: KinWidgetId.make(type) }),
      sourceWakeupId,
    });
    const question = card(2, "choice");
    const doc = card(3, "doc");
    const text = {
      ...agentMessage(4, {
        clientMessageId: "reply:tidewater",
        body: "Rhea, Zoya has two pickup options for Tidewater Freight.",
      }),
      sourceWakeupId,
    };
    const next = card(5, "choice-next");
    const otherTurn = {
      ...card(6, "choice-other"),
      sourceWakeupId: KinWakeupId.make("later-turn"),
    };
    const prior = ownMessage(1);
    const delta = {
      _tag: "draft" as const,
      draftId: "tidewater",
      agentId: KIN_FIXTURE_AGENT,
      offset: 0,
      text: text.body,
      sourceWakeupId,
    };
    const live = applyKinChatEvent(feed([prior, question, doc]), delta, text.createdAt);
    const order = (rows: ReadonlyArray<KinMessage>, drafts = emptyKinChat.drafts) =>
      shape(messageRows(rows, viewer, new Set(), streamingAt, drafts)).map((row) =>
        typeof row === "string" ? row : row[0],
      );
    expect([
      order(live.messages),
      order(live.messages, live.drafts),
      order([prior, question, doc, text, next, otherTurn]),
      order([prior, question, { ...otherTurn, seq: 3 }, text]),
      order([
        prior,
        {
          ...question,
          sourceWakeupId: otherTurn.sourceWakeupId,
          body: "The earlier turn already answered.",
        },
        text,
      ]),
    ]).toEqual([
      ["fixture-1", "m2", "m3"],
      ["fixture-1", "reply:tidewater", "m2", "m3"],
      ["fixture-1", "reply:tidewater", "m2", "m3", "m5", "m6"],
      ["fixture-1", "m2", "m6", "reply:tidewater"],
      ["fixture-1", "m2", "reply:tidewater"],
    ]);
  });

  it("only a posted reply from the card's exact turn makes it readable before presence ends", () => {
    const wakeupId = KinWakeupId.make("juniper-turn");
    const card = agentMessage(2, {
      sourceWakeupId: wakeupId,
      body: "",
      widgetId: KinWidgetId.make("choice:juniper"),
      ordinaryTurnAsk: true,
    });
    const progress = agentMessage(3, {
      sourceWakeupId: wakeupId,
      body: "Checking Juniper Cold Chain's order.",
      progress: true,
    });
    const words = agentMessage(4, { sourceWakeupId: wakeupId, body: "The order is ready." });
    const other = {
      ...words,
      author: { ...words.author, agentId: KIN_FIXTURE_QA } as KinMessage["author"],
    };
    const presence: KinPresence = {
      agentId: KIN_FIXTURE_AGENT,
      wakeupId,
      state: "writing",
      label: null,
      startedAt: words.createdAt,
      since: words.createdAt,
    };
    const read = (tail: KinMessage, line = presence) =>
      kinChatFeedRows({
        chatId: KIN_FIXTURE_CHAT_ID,
        live: { ...feed([ownMessage(1), card, progress, tail]), presence: [line] },
        earlier: emptyKinChat,
        exhausted: true,
        outbox: [],
        viewer,
        expandedRuns: new Set(),
        dayStart: streamingAt,
        teamRoomId: null,
        direct: true,
        formatTime: () => "",
        landOn: null,
        caughtUp: true,
        ownsLead: true,
        agentName: null,
        retired: false,
        readOnly: false,
      }).latestSeq;
    expect([
      read(other),
      read({ ...words, sourceWakeupId: KinWakeupId.make("not-this-turn") }),
      read({ ...words, chatId: "other-chat" as KinMessage["chatId"] }),
      read(words),
      read(other, { ...presence, agentId: KIN_FIXTURE_QA }),
    ]).toEqual([1, 1, 1, 4, 4]);
  });

  it("draws a reply's buttons and receipt after its last separate card", () => {
    const sourceWakeupId = KinWakeupId.make("tidewater-footer");
    const question = agentMessage(2, {
      sourceWakeupId,
      body: "",
      widgetId: KinWidgetId.make("choice"),
    });
    const doc = agentMessage(3, { sourceWakeupId, body: "", widgetId: KinWidgetId.make("doc") });
    const text = agentMessage(4, {
      sourceWakeupId,
      body: "I updated the Tidewater Freight draft.",
      links: [
        {
          text: "Tidewater Freight draft",
          to: { _tag: "record", key: "D-12", kind: "doc" },
          note: null,
        },
      ],
      turnChanges: {
        count: 1,
        more: 0,
        items: [
          {
            key: "D-12",
            title: "Tidewater Freight draft",
            what: "updated",
            change: { agentId: KIN_FIXTURE_AGENT, seq: 1 },
            undoable: true,
            undone: false,
          },
        ],
      },
    });
    const footer = `footer:${text.messageId}`;
    const draw = (messages: ReadonlyArray<KinMessage>) => messageRows(messages, viewer, new Set());
    expect(draw([question, doc, text]).map((row) => row.key)).toEqual([
      text.messageId,
      question.messageId,
      doc.messageId,
      footer,
    ]);
    expect(draw([question, doc, text])).toMatchObject([
      { type: "message", footerInFeed: true, message: text },
      { type: "message" },
      { type: "message" },
      { type: "footer", message: text },
    ]);
    expect(draw([question, text, doc]).map((row) => row.key)).toEqual([
      text.messageId,
      question.messageId,
      doc.messageId,
      footer,
    ]);
    expect(draw([{ ...text, widgetId: doc.widgetId }]).map((row) => row.key)).toEqual([
      text.messageId,
    ]);
    expect(draw([text]).map((row) => row.key)).toEqual([text.messageId]);
    // The phone opens what a reply names from its menu: the receipt still follows the card.
    expect(
      messageRows([question, doc, text], viewer, new Set(), undefined, [], false, false, true).at(
        -1,
      ),
    ).toMatchObject({ type: "footer", key: footer });
  });

  it("collects a reply group's buttons once after the last bubble or card", () => {
    const sourceWakeupId = KinWakeupId.make("invented-reply");
    const realBase = "send:reply:turn-item:provider:claudeAgent:native-item:item-1";
    const sendBase = "send:kin-send:wake-1";
    const linked = (
      seq: number,
      links: NonNullable<KinMessage["links"]>,
      body: string,
      clientMessageId?: string,
    ) =>
      agentMessage(seq, {
        sourceWakeupId,
        ...(clientMessageId === undefined ? {} : { clientMessageId }),
        body,
        links,
      });
    const recordLink = (key: string, text: string, kind: "doc" | "task" | "client" = "doc") => ({
      text,
      to: { _tag: "record" as const, key, kind },
      note: null,
    });
    const w2 = recordLink("W-2", "Patient onboarding copy and walkthrough", "task");
    const clinic = recordLink("C-1", "Lumen Grove Clinics", "client");
    const d11 = recordLink("D-11", "Checklist: chasing INV/26-27/004", "doc");
    const inv = recordLink("INV-4", "INV/26-27/004", "doc");
    const draw = (messages: ReadonlyArray<KinMessage>) => messageRows(messages, viewer, new Set());

    // Three bubbles naming the same record twice (bubbles 1 & 3) and one client once (bubble 2),
    // tested with real `send:reply:…` ids and with viewer-stripped ids (`clientMessageId: undefined`).
    for (const ids of [
      [realBase, `${realBase}~b2`, `${realBase}~b3`, `${realBase}~b4`],
      [sendBase, `${sendBase}~b2`, `${sendBase}~b3`, `${sendBase}~b4`],
      [undefined, undefined, undefined, undefined],
    ] as const) {
      const first = linked(2, [w2], "First paragraph about W-2.", ids[0]);
      const second = linked(3, [clinic], "Second paragraph about Lumen Grove Clinics.", ids[1]);
      const third = linked(4, [w2], "Third paragraph mentioning W-2 again.", ids[2]);
      const later = {
        ...linked(5, [d11], "Separate later turn.", ids[3]),
        sourceWakeupId: KinWakeupId.make("other-turn"),
      };
      const footer = {
        type: "footer",
        key: `footer:${third.messageId}`,
        message: third,
        buttons: [
          { id: "record:W-2", label: "Open Patient onboarding copy and walkthrough" },
          { id: "record:C-1", label: "Open Lumen Grove Clinics" },
        ],
      };
      const group = [first, second, third].map((message) => ({
        type: "message",
        footerInFeed: true,
        message,
      }));
      expect(draw([first, second, third, later])).toMatchObject([
        ...group,
        footer,
        { type: "message", message: later },
      ]);
      expect(draw([first]).map((row) => row.type)).toEqual(["message"]);
      // Where the buttons live in each message's menu, nothing stands under the group.
      expect(
        messageRows(
          [first, second, third],
          viewer,
          new Set(),
          undefined,
          [],
          false,
          false,
          true,
        ).map((row) => row.type),
      ).toEqual(["message", "message", "message"]);
    }

    // Two bubbles plus a doc card: one combined footer row after the doc card.
    const docCard = agentMessage(1, {
      sourceWakeupId,
      body: "",
      widgetId: KinWidgetId.make("doc"),
    });
    const b1 = linked(2, [clinic], "Orbit Dental checklist overview.", realBase);
    const b2 = linked(3, [inv], "INV/26-27/004 is 12 days overdue.", `${realBase}~b2`);
    expect(draw([docCard, b1, b2])).toMatchObject([
      { type: "message", footerInFeed: true, message: b1 },
      { type: "message", footerInFeed: true, message: b2 },
      { type: "message", message: docCard },
      {
        type: "footer",
        key: `footer:${b2.messageId}`,
        message: b2,
        buttons: [
          { id: "record:C-1", label: "Open Lumen Grove Clinics" },
          { id: "record:INV-4", label: "Open INV/26-27/004" },
        ],
      },
    ]);
  });

  it("keeps a draft's key and author line when its message lands, so the bubble stays put", () => {
    const before = [ownMessage(1), reply(2, "a", "First.")];
    const streaming = messageRows(before, viewer, new Set(), streamingAt, [draft(3, "b", "Sec")]);
    const landed = messageRows([...before, reply(3, "b", "Second.")], viewer, new Set());
    expect(shape(streaming)).toEqual(shape(landed));
    expect(streaming[2]).toMatchObject({ type: "draft", authorLabel: "Tech lead" });
    expect(kinRowSeq(streaming[2]!)).toBe(0);
    // The first reply of a turn carries the author line while streaming and after.
    expect(
      shape(messageRows([ownMessage(1)], viewer, new Set(), streamingAt, [draft(2, "a", "Fi")])),
    ).toEqual([
      ["fixture-1", false],
      ["reply:a", true],
    ]);
  });
});

describe("progress updates", () => {
  const turn = KinWakeupId.make("3f1c9a52-7d4e-4b8a-9c21-6e0f5a7b2d13");
  const update = (seq: number, body: string, overrides: Partial<KinMessage> = {}) =>
    agentMessage(seq, { sourceWakeupId: turn, progress: true, body, ...overrides });
  const replyKey = "send:reply:turn-item:provider:claudeAgent:native-item:item-7";
  const bubble = (seq: number, body: string, key: string | undefined) =>
    agentMessage(seq, {
      sourceWakeupId: turn,
      body,
      ...(key === undefined ? {} : { clientMessageId: key }),
    });
  const card = agentMessage(3, {
    sourceWakeupId: turn,
    body: "",
    widgetId: KinWidgetId.make("choice:tidewater-mismatches"),
  });
  const asked = { ...ownMessage(1), body: "Reconcile Tidewater Freight's November invoices." };
  const first = update(2, "Reading the bank feed and November's invoices first.");
  const second = update(4, "Found 3 mismatches; checking which are timing.");
  const keys = (messages: ReadonlyArray<KinMessage>, clearUpdates: boolean) =>
    messageRows(messages, viewer, new Set(), undefined, [], false, clearUpdates).map(
      (row) => row.key,
    );

  // Viewers get the keys stripped (`messageForViewer`), so both shapes must draw alike.
  it.each([
    ["keyed", replyKey, `${replyKey}~b2`],
    ["as a person reads them", undefined, undefined],
  ] as const)(
    "keeps the turn's order, and clears its updates once the reply posts (%s)",
    (_, k1, k2) => {
      const b1 = bubble(5, "Two of the three are timing; INV-0433 is short by $120.", k1);
      const b2 = bubble(6, "I flagged INV-0433 for Rhea.", k2);
      const turnRows = [asked, first, card, second, b1, b2];
      const withReply = [asked.messageId, b1.messageId, b2.messageId, card.messageId];
      const stopped = agentMessage(7, {
        author: { _tag: "system" },
        messageId: `kin-partway:${turn}` as KinMessage["messageId"],
        body: "Tech lead stopped partway.",
      });
      expect([
        keys(turnRows, false),
        keys(turnRows, true),
        keys([asked, first, card, second], false),
        keys([asked, first, card, second], true),
        keys([asked, first, card, second, stopped], true),
        keys([asked, first, card, second, { ...b1, status: "deleted" }], true),
        keys(
          [asked, first, card, second, { ...b1, sourceWakeupId: KinWakeupId.make("a-later-turn") }],
          true,
        ),
      ]).toEqual([
        [
          asked.messageId,
          first.messageId,
          second.messageId,
          b1.messageId,
          b2.messageId,
          card.messageId,
        ],
        withReply,
        [asked.messageId, first.messageId, second.messageId, card.messageId],
        [asked.messageId, first.messageId, second.messageId, card.messageId],
        [asked.messageId, first.messageId, second.messageId, card.messageId, stopped.messageId],
        [asked.messageId, first.messageId, second.messageId, card.messageId, b1.messageId],
        [asked.messageId, first.messageId, second.messageId, card.messageId, b1.messageId],
      ]);
    },
  );

  it("never joins a reply's group, so the reply's buttons are its own", () => {
    const linked = update(2, "Checking INV-0433 against the bank feed.", {
      links: [{ text: "INV-0433", to: { _tag: "record", key: "INV-12", kind: "doc" }, note: null }],
    });
    const reply = bubble(3, "INV-0433 is short by $120.", undefined);
    const rows = messageRows([linked, reply], viewer, new Set());
    expect(rows.map((row) => row.type)).toEqual(["message", "message"]);
    expect(rows[0]).not.toHaveProperty("footerInFeed");
    expect(rows[1]).toMatchObject({ continues: true });
    expect(kinReplyButtons(linked)).toEqual([]);
  });

  it("is never counted as unseen", () => {
    const messages = [asked, first, second, bubble(5, "Done.", replyKey)];
    expect(kinUnseenCount(messages, 1, KIN_FIXTURE_OWNER)).toBe(1);
  });
});

describe("kinPresenceLine", () => {
  const start = Date.parse("2026-11-08T09:00:00.000Z");
  const iso = (ms: number) => new Date(start + ms).toISOString();
  const presence = (overrides: Partial<KinPresence> = {}): KinPresence => ({
    agentId: KIN_FIXTURE_AGENT,
    wakeupId: "w1" as KinPresence["wakeupId"],
    state: "thinking",
    label: null,
    startedAt: iso(0),
    since: iso(0),
    ...overrides,
  });
  const text = (p: KinPresence, at: number) => kinPresenceLine(p, start + at)?.text;

  it("names each state in one static line; a note or tool label wins", () => {
    expect(kinPresenceLine(undefined, start)).toBeNull();
    expect(text(presence(), 0)).toBe("Thinking…");
    expect(text(presence({ state: "writing" }), 0)).toBe("Writing a reply…");
    expect(text(presence({ state: "working" }), 0)).toBe("Working…");
    expect(text(presence({ state: "working", label: "Checking memory" }), 0)).toBe(
      "Checking memory",
    );
    expect(text(presence({ state: "working", label: "x".repeat(80) }), 0)).toHaveLength(60);
    expect(kinPresenceNeedsClock(presence({ state: "working" }))).toBe(false);
    // Older servers' `seen` shows nothing: the line starts with the wake-up's own state.
    expect(kinPresenceLine(presence({ state: "seen", wakeupId: null }), start)).toBeNull();
  });

  it("shows a slow start's wait after 20 s, announcing it once", () => {
    const starting = presence({ state: "starting", since: iso(5_000) });
    expect(text(starting, KIN_SLOW_START_AFTER_MS - 1)).toBe("Starting…");
    expect(text(starting, KIN_SLOW_START_AFTER_MS)).toBe("Starting · 0:20");
    expect(text(starting, 35_000)).toBe("Starting · 0:35");
    expect(kinPresenceLine(starting, start + 20_000)?.announcement).toBe(
      kinPresenceLine(starting, start + 35_000)?.announcement,
    );
    expect(kinPresenceNeedsClock(starting)).toBe(true);
    const queued = presence({ state: "starting", label: "Queued", wakeupId: null });
    expect(text(queued, KIN_SLOW_START_AFTER_MS - 1)).toBe("Queued");
    expect(text(queued, 65_000)).toBe("Queued · 1:05");
    expect(kinPresenceLine(queued, start + 65_000)?.announcement).toBe("Queued");
    expect(kinPresenceNeedsClock(queued)).toBe(true);
  });

  it("counts a stall's minutes from the last output, never under 2", () => {
    const stalled = presence({ state: "stalled", since: iso(60_000) });
    expect(kinPresenceLine(stalled, start + 60_000)).toMatchObject({
      text: "No output for 2 min",
      stalled: true,
      subtitle: "No output",
    });
    expect(text(stalled, 60_000 + 5 * 60_000 + 59_000)).toBe("No output for 5 min");
    expect(kinPresenceLine(stalled, start + 60_000)?.announcement).toBe(
      kinPresenceLine(stalled, start + 600_000)?.announcement,
    );
    expect(kinPresenceNeedsClock(stalled)).toBe(true);
  });
});

describe("kinDayLabel", () => {
  const now = new Date(2026, 10, 8, 12);
  it.each([
    ["earlier today", localIso(8, 0), "Today"],
    ["late yesterday", new Date(2026, 10, 7, 23, 59).toISOString(), "Yesterday"],
    [
      "earlier this year",
      localIso(3, 9),
      new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        day: "numeric",
        month: "short",
      }).format(new Date(2026, 10, 3, 9)),
    ],
    [
      "another year",
      new Date(2025, 11, 31, 9).toISOString(),
      new Intl.DateTimeFormat(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
      }).format(new Date(2025, 11, 31, 9)),
    ],
  ])("names %s", (_name, iso, label) => {
    expect(kinDayLabel(iso, now)).toBe(label);
  });
});

describe("message labels", () => {
  const row = (overrides: Partial<KinMessage>) =>
    messageRows([agentMessage(1, overrides)], viewer, new Set())[0] as Extract<
      KinFeedRow,
      { type: "message" }
    >;
  const ownRow = (body: string) =>
    messageRows([{ ...ownMessage(1), body }], viewer, new Set())[0] as Extract<
      KinFeedRow,
      { type: "message" }
    >;

  it.each([
    [
      "markdown reads as plain text",
      row({
        body: "Fixed and pushed. PR #212 is ready:\n\n- freezes the clock per test\n- drops the 2 s sleep",
      }),
      "Tech lead, agent. Fixed and pushed. PR #212 is ready: freezes the clock per test. drops the 2 s sleep. 9:30.",
    ],
    [
      "code fences keep their code",
      row({
        body: "Here's the plan:\n\n```ts\nconst timeout = Duration.seconds(10);\n```\n\nI'll start after lunch.",
      }),
      "Tech lead, agent. Here's the plan: const timeout = Duration.seconds(10); I'll start after lunch. 9:30.",
    ],
    [
      "own messages and emphasis",
      ownRow("Thanks. Let's keep the **fixed timeout** for now"),
      "You. Thanks. Let's keep the fixed timeout for now. 9:30.",
    ],
    [
      "a progress update says it is one",
      row({ progress: true, body: "Checking the bank feed" }),
      "Tech lead, agent, update. Checking the bank feed. 9:30.",
    ],
    [
      "link text, not its address",
      row({ body: "See [PR 212](https://github.com/o/r/pull/212) and `payments.test.ts`." }),
      "Tech lead, agent. See PR 212 and payments.test.ts. 9:30.",
    ],
    [
      "no thread address",
      row({ body: "Reviewed in t3-thread://v2/ab12." }),
      "Tech lead, agent. Reviewed in. 9:30.",
    ],
    [
      "a suggestion says it isn't sent",
      row({ body: "Merge it?", status: "suggested" }),
      "Tech lead, agent. Merge it? 9:30. Suggestion, not sent yet.",
    ],
    [
      "an agent's update",
      row({ body: "Done", editedAt: "2026-11-08T09:31:00.000Z" }),
      "Tech lead, agent. Done. 9:30. Updated.",
    ],
    [
      "a deleted message",
      row({ body: "secret", status: "deleted" }),
      "Tech lead, agent. Message deleted. 9:30.",
    ],
    [
      "a message its agent withdrew, as its one line",
      row({
        body: "",
        status: "deleted",
        withdrawn: { why: "the client paid", at: "2026-11-08T11:00:00.000Z" },
      }),
      "Tech lead withdrew a message: the client paid. 9:30.",
    ],
    [
      "a card with a caption, which the card itself labels",
      row({ body: "Started", widgetId: "w1" as KinMessage["widgetId"] }),
      "Tech lead, agent. Started. 9:30.",
    ],
    [
      "a page's figure by its title, not its id",
      row({
        body: "Two are late.\n\n```kin_visual This week\nf_aaaaaaaaaa\n```",
        embeds: [{ _tag: "visual", title: "This week", attachmentId: "a1", height: 90 }],
      }),
      "Tech lead, agent. Two are late. This week. 9:30.",
    ],
    [
      "a body ending in an ellipsis",
      row({ body: "Checking the logs…" }),
      "Tech lead, agent. Checking the logs… 9:30.",
    ],
  ])("%s", (_name, messageRow, label) => {
    expect(kinMessageLabel(messageRow, "9:30")).toBe(label);
  });

  it.each([
    ["adds a period", ["Task: Fix CI", "Working"], "Task: Fix CI. Working."],
    [
      "keeps a period",
      ["Exactly once.", "Waiting for connection"],
      "Exactly once. Waiting for connection.",
    ],
    ["keeps a question mark", ["Why is CI red?", "Working"], "Why is CI red? Working."],
    ["keeps an exclamation mark", ["Shipped!", "Done"], "Shipped! Done."],
    ["keeps an ellipsis", ["Thinking…", "Waiting"], "Thinking… Waiting."],
    ["trims before checking the end", ["Sent. ", null, "  ", "9:30"], "Sent. 9:30."],
  ])("kinSentences %s", (_name, parts, label) => {
    expect(kinSentences(parts)).toBe(label);
  });

  it("lists each link once, markdown and bare, for the bubble's actions", () => {
    expect(
      kinMessageLinks(
        "See [PR 212](https://github.com/o/r/pull/212), then https://t3.codes/docs. Also <https://a.b/c>",
      ),
    ).toEqual([
      { label: "PR 212", href: "https://github.com/o/r/pull/212" },
      { label: "https://t3.codes/docs", href: "https://t3.codes/docs" },
      { label: "https://a.b/c", href: "https://a.b/c" },
    ]);
    expect(kinMessageLinks("No links here.")).toEqual([]);
  });

  it.each([
    ["keeps GitHub link text", "[PR 212](https://github.com/o/r/pull/212)", "PR 212"],
    ["names a host other than GitHub", "[the docs](https://t3.codes/docs)", "the docs · t3.codes"],
    [
      "keeps text that shows the real host",
      "[t3.codes/docs](https://t3.codes/docs)",
      "t3.codes/docs",
    ],
    [
      "names the real host behind a look-alike",
      "[github.com/o/r](https://github.com.evil.example/o/r)",
      "github.com/o/r · github.com.evil.example",
    ],
    [
      "names the real host when GitHub text points elsewhere",
      "[github.com/o/r/pull/1](https://evil.example/pull/1)",
      "github.com/o/r/pull/1 · evil.example",
    ],
    [
      "names GitHub when the text names another host",
      "[t3.codes](https://github.com/o/r)",
      "t3.codes · github.com",
    ],
  ])("labels a link's action: %s", (_name, body, label) => {
    expect(kinMessageLinks(body).map((link) => link.label)).toEqual([label]);
  });

  it.each([
    ["a phone number", "[Call me](tel:+15551234)"],
    ["a text message", "[Text me](sms:+15551234)"],
    ["a T3 deep link", "[Open](t3code://threads/1)"],
    ["a script", "[Run](javascript:alert(1))"],
    ["a relative path", "[Notes](/notes/today)"],
    ["an image", "![pixel](https://attacker.example/p.png?d=secret)"],
  ])("offers no action for %s", (_name, body) => {
    expect(kinMessageLinks(body)).toEqual([]);
  });
});

describe("kinLinkToOpen", () => {
  it.each([
    ["https://github.com/o/r/pull/212", "https://github.com/o/r/pull/212"],
    ["http://localhost:3773/docs", "http://localhost:3773/docs"],
    ["tel:+15551234", null],
    ["sms:+15551234", null],
    ["t3code://threads/1", null],
    ["javascript:alert(1)", null],
    ["mailto:a@b.example", null],
    ["/notes/today", null],
    ["not a url", null],
  ])("%s", (href, opens) => {
    expect(kinLinkToOpen(href)).toBe(opens);
  });
});

describe("message images", () => {
  // `![](…?d=<data>)` in an agent's message would leak data if the chat fetched it on open.
  const image = { href: "https://attacker.example/p.png?d=secret", alt: "status", title: null };

  it.each([
    [
      "an inline image",
      "Done ![status](https://attacker.example/p.png?d=secret) ok",
      "Done Image: status ok",
    ],
    ["an image without alt", "![](https://attacker.example/p.png)", "Image"],
    [
      "a reference image",
      "![x][1]\n\n[1]: https://attacker.example/p.png",
      "Image: x\n\n[1]: https://attacker.example/p.png",
    ],
    ["an HTML image", 'a <IMG src="https://attacker.example/p.png"> b', "a Image b"],
    ["a plain link", "[docs](https://example.com)", "[docs](https://example.com)"],
    [
      "a thread link",
      "Read [Dev's review](t3-thread://v2/ab12) first.",
      "Read Dev's review first.",
    ],
    ["a bare thread address", "Notes: see t3-thread://v2/ab12.", "Notes: see."],
    ["an autolinked thread address", "Done <t3-thread://v2/ab12> today", "Done today"],
    [
      "a thread link beside a web link",
      "[Review](t3-thread://v2/ab12) on [#212](https://example.com/pull/212)",
      "Review on [#212](https://example.com/pull/212)",
    ],
    ["a thread link in code", "`[Review](t3-thread://v2/ab12)`", "`Review`"],
  ])("renders %s as text before parsing", (_name, body, rendered) => {
    expect(kinBodyMarkdown(body)).toBe(rendered);
  });

  it.each([
    ["keeps a doc file's image", "a ![Plan](kin-file:Ab_1-c) b", "a ![Plan](kin-file:ab_1-c) b"],
    ["reads a bracketed source with a title", '![x](<kin-file:ab> "t")', "![x](kin-file:ab)"],
    ["drops any other image", "![x](https://attacker.example/kin-file:ab)", "Image: x"],
    ["drops a reference image", "![x][1]\n\n[1]: kin-file:ab", "Image: x\n\n[1]: kin-file:ab"],
    ["drops an HTML image", '<img src="kin-file:ab">', "Image"],
    ["reads a thread link as its words", "[Review](t3-thread://v2/ab12)", "Review"],
  ])("a doc's body %s", (_name, body, rendered) => {
    expect(kinDocMarkdown(body)).toBe(rendered);
  });

  it("writes a doc file's image source as the reader asks", () => {
    expect(kinDocMarkdown("![x](kin-file:ab)", (id) => `#${id}`)).toBe("![x](#ab)");
  });

  it("resolves no source, so the renderer requests nothing", () => {
    expect(kinImageSource()).toEqual({ uri: "" });
  });

  it.each([
    ["names its alt text", image, "Image: status"],
    ["falls back without alt text", { ...image, alt: null }, "Image"],
    ["ignores blank alt text", { ...image, alt: "  " }, "Image"],
  ])("draws a block image as text: %s", (_name, request, text) => {
    expect(kinImageText(request)).toBe(text);
  });
});

describe("kinSeqToMarkRead", () => {
  const base = { seesEnd: true, latestSeq: 9, markedSeq: 4, attemptedSeq: 4, unread: 2 };
  it.each([
    ["marks the latest seq when the reader sees the end", base, 9],
    ["waits while the reader is away from the end", { ...base, seesEnd: false }, null],
    ["sends a seq once", { ...base, markedSeq: 9 }, null],
    ["skips a chat with nothing unread", { ...base, unread: 0 }, null],
    ["marks before the inbox has counted unread", { ...base, unread: null }, 9],
    ["doesn't resend a seq the host refused", { ...base, attemptedSeq: 9 }, null],
    ["sends a seq that arrived after a refusal", { ...base, attemptedSeq: 7 }, 9],
    [
      "clears the Team room's new dot, which shows no count",
      { ...base, unread: kinUnreadToMark({ unread: 0, fresh: true }) },
      9,
    ],
  ] as const)("%s", (_name, input, seq) => {
    expect(kinSeqToMarkRead(input)).toBe(seq);
  });
});

describe("kinMarkReadRearms", () => {
  const away = { connected: false, focused: false };
  it.each([
    ["on reconnect", { connected: false, focused: true }, { connected: true, focused: true }, true],
    ["on refocus", { connected: true, focused: false }, { connected: true, focused: true }, true],
    [
      "not on a disconnect",
      { connected: true, focused: true },
      { connected: false, focused: true },
      false,
    ],
    ["not while nothing changed", away, away, false],
  ] as const)("rearms %s", (_name, was, now, rearms) => {
    expect(kinMarkReadRearms(was, now)).toBe(rearms);
  });
});

describe("new messages pill", () => {
  it("counts only others' messages past the seq the reader left the end at", () => {
    const messages = all.slice(0, 10);
    expect(kinUnseenCount(messages, 10, KIN_FIXTURE_OWNER)).toBe(0);
    // Seqs 7-10 alternate owner and lead.
    expect(kinUnseenCount(messages, 6, KIN_FIXTURE_OWNER)).toBe(2);
    expect(kinUnseenCount(messages, 6, null)).toBe(4);
  });
});

describe("new line", () => {
  const mine = (seq: number) =>
    ({ ...all.find((m) => m.author._tag === "human")!, messageId: `o${seq}`, seq }) as KinMessage;
  const opened = (messages: ReadonlyArray<KinMessage>, readSeq?: number) =>
    applyKinChatEvent(emptyKinChat, {
      _tag: "backlog",
      messages,
      widgets: [],
      lastSeq: latestKinSeq(messages),
      ...(readSeq === undefined ? {} : { readSeq }),
    });
  const lineOf = (state: KinChatState, held: ReturnType<typeof kinNextNewLineHold> = null) => {
    const hold = kinNextNewLineHold(
      held,
      "chat",
      kinOwnReadSeq(state, "me"),
      latestKinSeq(state.messages),
    );
    return { hold, seq: kinNewLineSeq(state.messages, hold, KIN_FIXTURE_OWNER) };
  };
  const agentRun = [agentMessage(1), mine(2), agentMessage(3), mine(4), agentMessage(5)];

  it.each([
    ["nothing after the mark", agentRun, 5, null],
    ["only the viewer's own after the mark", [...agentRun, mine(6)], 5, null],
    ["mixed after the mark", agentRun, 2, 3],
    ["own first, then another's", agentRun, 3, 5],
    ["a host without the mark", agentRun, undefined, null],
    ["a page that starts after the mark", agentRun.slice(2), 0, null],
  ] as const)("%s", (_, messages, readSeq, expected) => {
    expect(lineOf(opened(messages, readSeq)).seq).toBe(expected);
  });

  it("holds where the chat opened it while it is open, whatever the viewer's mark does", () => {
    const open = opened(agentRun, 2);
    const first = lineOf(open);
    expect(first.seq).toBe(3);
    // Opening moves the viewer's seen mark at once: the line stays.
    const seen = applyKinChatEvent(open, {
      _tag: "read",
      memberId: KinMemberId.make("me"),
      seq: 5,
    });
    expect(lineOf(seen, first.hold)).toEqual(first);
    // A message arriving while the chat is open lands below the line.
    const arrived = applyKinChatEvent(seen, { _tag: "message", message: agentMessage(6) });
    expect(lineOf(arrived, first.hold)).toEqual(first);
    // A reply, and the seen mark it moves, leave it where it is too.
    const replied = applyKinChatEvent(
      applyKinChatEvent(arrived, { _tag: "message", message: mine(7) }),
      { _tag: "read", memberId: KinMemberId.make("me"), seq: 7 },
    );
    expect(lineOf(replied, first.hold)).toEqual(first);
    // Opened again with nothing new (a fresh hold from the mark now): no line.
    expect(lineOf(replied).seq).toBeNull();
    // Another chat gets its own hold.
    expect(kinNextNewLineHold(first.hold, "other", 0, 5)).toEqual({
      chatId: "other",
      mark: 0,
      upTo: 5,
    });
    // Nothing new at open: a message arriving while open gets no line either.
    const read = opened(agentRun, 5);
    const none = lineOf(read);
    const later = applyKinChatEvent(read, { _tag: "message", message: agentMessage(6) });
    expect(lineOf(later, none.hold).seq).toBeNull();
  });
});

describe("kinChatScreenState", () => {
  const host = (connected: boolean): KinHost => ({
    _tag: "host",
    environmentId: "env" as EnvironmentId,
    connected,
    probe: connected ? { _tag: "ready", orgs: { orgs: [], me: [] } } : { _tag: "pending" },
  });
  const synced = (value: KinChatState, live = true) =>
    AsyncResult.success({ value, live, savedAt: null });

  it("shows a cached feed offline, and ends on left or closed", () => {
    expect(kinChatScreenState(host(false), synced(feed(all.slice(0, 3)), false))._tag).toBe(
      "ready",
    );
    expect(kinChatScreenState(host(false), null)._tag).toBe("offline");
    const connecting = { ...host(false), connecting: true } as KinHost;
    expect(kinChatScreenState(connecting, null)._tag).toBe("loading");
    expect(kinChatScreenState(connecting, AsyncResult.initial(true))._tag).toBe("loading");
    expect(kinChatScreenState(connecting, synced(feed(all.slice(0, 3)), false))).toMatchObject({
      _tag: "ready",
      offline: false,
    });
    expect(kinChatScreenState(host(false), synced(feed(all.slice(0, 3)), false))).toMatchObject({
      offline: true,
    });
    expect(kinChatScreenState(host(true), null)._tag).toBe("loading");
    expect(kinChatScreenState(host(true), synced({ ...emptyKinChat, left: true }))).toEqual({
      _tag: "gone",
      reason: "left",
    });
    expect(
      kinChatScreenState(host(true), synced({ ...emptyKinChat, closed: "not_found" })),
    ).toEqual({ _tag: "gone", reason: "not_found" });
  });

  it("keeps the loaded feed when its stream fails, with the error above it", () => {
    const loaded = synced(feed(all.slice(0, 3)));
    const failed = AsyncResult.failure(Cause.fail(new Error("Avalon Flow went away")), {
      previousSuccess: Option.some(loaded),
    });
    expect(kinChatScreenState(host(true), failed)).toMatchObject({
      _tag: "ready",
      error: "Avalon Flow went away",
    });
    expect(kinChatScreenState(host(false), failed)).toMatchObject({ _tag: "ready", error: null });
    expect(kinChatScreenState(host(true), synced(feed([])))).toMatchObject({ error: null });
  });
});

describe("kinChatStatusLine", () => {
  const task = (id: string, status: string, closedAt: string | null = null) =>
    ({
      widgetId: id,
      type: "task",
      closedAt,
      state: {
        taskId: id,
        environmentId: "env",
        threadId: null,
        remoteEnvironmentId: null,
        title: "Fix payments test",
        model: null,
        status,
        pullRequests: [],
        lastError: null,
        updatedAt: "2026-11-08T09:00:00.000Z",
      },
    }) as unknown as KinWidget;

  it("counts open working tasks only", () => {
    expect(kinChatStatusLine([])).toBeNull();
    expect(kinChatStatusLine([task("a", "working"), task("b", "done")])).toBe("Working on 1 task");
    expect(
      kinChatStatusLine([
        task("a", "working"),
        task("b", "working"),
        task("c", "working", "2026-11-08T09:00:00.000Z"),
      ]),
    ).toBe("Working on 2 tasks");
  });
});
