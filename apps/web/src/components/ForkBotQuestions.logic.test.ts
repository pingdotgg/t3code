import type { ForkBotItem } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildForkBotCards,
  buildForkBotDepartments,
  createForkBotSubmissionBuffer,
  filterByForkBotDepartment,
  FORK_BOT_DISMISS_TEXT,
  FORK_BOT_UNDO_WINDOW_MS,
  forkBotAskQuestion,
  type ForkBotDepartmentBot,
  forkBotDraftChoice,
  forkBotDraftClarificationMessage,
  forkBotDraftKey,
  forkBotItemAnswer,
  forkBotItemDismiss,
  forkBotItemKey,
  type ForkBotPendingUndoEntry,
  forkBotPickerDismissAnswers,
  hasEditableTextFocus,
  holdForkBotCardOrder,
  isForkBotDraftChoiceReady,
  isForkBotUndoShortcut,
  markForkBotDraftClarified,
  markForkBotDraftsSubmitted,
  markForkBotItemSending,
  markForkBotQuestionAnswered,
  pickerNamesItem,
  recommendedFirst,
  resolveForkBotDepartment,
  restoreForkBotDrafts,
  restoreForkBotItem,
  restoreForkBotQuestion,
  setForkBotDraftChoice,
  settleForkBotItem,
  settleForkBotQuestion,
  useForkBotQuestionsSession,
} from "./ForkBotQuestions.logic";

const picker = (botId: string, threadId: string, createdAt: string, question = "Which one?") => ({
  environmentId: "env",
  botId,
  threadId,
  createdAt,
  questions: [{ header: "Pick", question }],
});

const ask = {
  question: "Which one?",
  context: "Because.",
  options: [
    { label: "A (Recommended)", description: "The safe one." },
    { label: "B", description: "The fast one." },
  ],
};

const item = (
  botId: string,
  threadId: string,
  id: string,
  extra: { kind?: "decide" | "do"; due?: string; legacy?: boolean } = {},
) => {
  const kind = extra.kind ?? "decide";
  const entry: ForkBotItem = {
    id,
    kind,
    summary: `${id} summary`,
    ...(extra.due === undefined ? {} : { due: extra.due }),
    ...(kind === "decide" && !extra.legacy ? ask : {}),
  };
  return { environmentId: "env", botId, threadId, item: entry };
};

const NOW = Date.parse("2026-12-05T12:00:00Z");
const noSession = {
  sidebarOrder: [],
  answeredBots: new Map(),
  answeredItems: new Set<string>(),
  nowMs: NOW,
};

const draft = (threadId: string, turnItemId: string, createdAt: string) => ({
  environmentId: "env",
  botId: threadId,
  threadId,
  turnItemId,
  createdAt,
  text: "Running late",
});

const shape = (result: ReturnType<typeof buildForkBotCards>) =>
  result.groups.map((cards) =>
    cards.map((card) => {
      const label =
        card.kind === "picker"
          ? `picker:${card.botId}`
          : card.kind === "item"
            ? `item:${card.item.id}`
            : "draft";
      return [label, ...card.drafts.map((entry) => entry.turnItemId)].join("+");
    }),
  );

describe("buildForkBotCards", () => {
  it("does not label independent Inbox decisions as follow-ups", () => {
    const result = buildForkBotCards(
      [{ ...picker("ads", "t-ads", "2026-12-05T03:00:00Z"), requestId: "fork:inbox:demo:1" }],
      [],
      [],
      { ...noSession, answeredBots: new Map([["env\nads", { header: "Earlier" }]]) },
    );
    expect(result.groups[0]?.[0]?.followUpTo).toBeNull();
  });
  it("keeps a draft independent of an unrelated async decision", () => {
    const result = buildForkBotCards(
      [{ ...picker("ads", "t-ads", "2026-12-05T03:00:00Z"), requestId: "fork:inbox:ask:1" }],
      [],
      [draft("t-ads", "d-one", "2026-12-05T02:00:00Z")],
      noSession,
    );
    expect(shape(result)).toEqual([["draft+d-one", "picker:ads"]]);
  });
  it("groups cards by bot, placing each group where its first card sorts by due date", () => {
    const result = buildForkBotCards(
      [
        picker("quiet", "t-quiet", "2026-12-05T01:00:00Z"),
        picker("ads", "t-ads", "2026-12-05T02:00:00Z", "ADS-3: ship the new creative?"),
        picker("follow", "t-follow", "2026-12-05T03:00:00Z"),
        picker("first", "t-first", "2026-12-05T04:00:00Z"),
      ],
      [
        // Names the ads picker, so its due date ranks that card and it gets no card of its own.
        item("ads", "t-ads", "ADS-3", { due: "2026-12-10T12:00:00Z" }),
        // The quiet bot's dated ask leads, and pulls its undated picker up into its group.
        item("quiet", "t-quiet", "Q-1", { due: "2026-12-09T12:00:00Z" }),
        item("first", "t-first", "F-2"),
      ],
      [],
      {
        sidebarOrder: ["env\nt-first", "env\nt-follow", "env\nt-quiet", "env\nt-ads"],
        answeredBots: new Map([["env\nfollow", { header: "Venue" }]]),
        answeredItems: new Set(),
        nowMs: NOW,
      },
    );
    expect(shape(result)).toEqual([
      ["item:Q-1", "picker:quiet"],
      ["picker:ads"],
      ["picker:follow"],
      ["item:F-2", "picker:first"],
    ]);
  });

  it("shows actionable tasks alongside decisions and counts legacy asks separately", () => {
    const result = buildForkBotCards(
      [],
      [
        item("ads", "t-ads", "ADS-1"),
        item("ads", "t-ads", "ADS-2", { legacy: true }),
        item("ads", "t-ads", "ADS-3", { kind: "do", due: "2026-12-01T12:00:00Z" }),
      ],
      [],
      noSession,
    );
    expect(shape(result)).toEqual([["item:ADS-3", "item:ADS-1"]]);
    expect(result.olderAsks.map((entry) => entry.item.id)).toEqual(["ADS-2"]);
  });

  it("drops an answered ask until its bot asks something new under the same id", () => {
    const answered = item("ads", "t-ads", "ADS-4");
    const answeredItems = new Set([forkBotItemKey(answered)]);
    const asked = buildForkBotCards(
      [picker("ads", "t-ads", "2026-12-05T02:00:00Z", "ADS-30 budget?")],
      [item("ads", "t-ads", "ADS-3"), answered],
      [],
      { ...noSession, answeredItems },
    );
    expect(shape(asked)).toEqual([["item:ADS-3", "picker:ads"]]);
    expect(pickerNamesItem(picker("a", "t", "", "Decide ADS-3."), "ADS-3")).toBe(true);

    const followUp = { ...answered, item: { ...answered.item, question: "And the date?" } };
    expect(shape(buildForkBotCards([], [followUp], [], { ...noSession, answeredItems }))).toEqual([
      ["item:ADS-4"],
    ]);
  });

  it("puts a draft on the first picker its thread opened after it, or on a card of its own", () => {
    const result = buildForkBotCards(
      [
        picker("ads", "t-ads", "2026-12-05T03:00:00Z"),
        picker("ads", "t-ads", "2026-12-05T02:00:00Z"),
        picker("cfo", "t-cfo", "2026-12-05T02:00:00Z"),
      ],
      [],
      [
        draft("t-ads", "d-before", "2026-12-05T01:00:00Z"),
        draft("t-ads", "d-same", "2026-12-05T02:00:00Z"),
        // After every ads picker, and the cfo picker is another thread's.
        draft("t-ads", "d-after", "2026-12-05T04:00:00Z"),
      ],
      noSession,
    );
    expect(shape(result)).toEqual([
      // Like an undated ask, the draft's own card leads its thread's pickers.
      ["draft+d-after", "picker:ads+d-before+d-same", "picker:ads"],
      ["picker:cfo"],
    ]);
  });
});

describe("snoozed asks", () => {
  const snoozedUntil = (entry: ReturnType<typeof item>, until: string) => ({
    ...entry,
    item: { ...entry.item, snoozedUntil: until },
  });
  const items = [
    snoozedUntil(item("ads", "t-ads", "ADS-1"), "2026-12-06T09:00:00Z"),
    item("ads", "t-ads", "ADS-2"),
    snoozedUntil(item("cfo", "t-cfo", "CFO-1"), "2026-12-05T15:00:00Z"),
  ];

  it("leave the page until their time, listed soonest first, and come back after it", () => {
    const hidden = buildForkBotCards([], items, [], noSession);
    expect(shape(hidden)).toEqual([["item:ADS-2"]]);
    expect(hidden.snoozed.map((entry) => entry.item.id)).toEqual(["CFO-1", "ADS-1"]);

    const afterFirstWake = buildForkBotCards([], items, [], {
      ...noSession,
      nowMs: Date.parse("2026-12-05T15:00:00Z"),
    });
    expect(shape(afterFirstWake)).toEqual([["item:ADS-2"], ["item:CFO-1"]]);
    expect(afterFirstWake.snoozed.map((entry) => entry.item.id)).toEqual(["ADS-1"]);

    const afterBoth = buildForkBotCards([], items, [], {
      ...noSession,
      nowMs: Date.parse("2026-12-06T09:00:00Z"),
    });
    expect(shape(afterBoth)).toEqual([["item:ADS-1", "item:ADS-2"], ["item:CFO-1"]]);
    expect(afterBoth.snoozed).toEqual([]);
  });

  it("wakes a decision at its deadline without duplicating its named ask or hiding its draft", () => {
    const asleep = {
      ...picker("ads", "t-ads", "2026-12-05T03:00:00Z"),
      requestId: "fork:inbox:demo:1",
      questions: [
        {
          header: "Ads",
          question: "ADS-2: release?",
          forkRevision: 1,
          forkSnoozedUntil: "2026-12-05T15:00:00Z",
        },
      ],
    };
    const cards = (nowMs: number) =>
      buildForkBotCards(
        [asleep],
        [item("ads", "t-ads", "ADS-2")],
        [draft("t-ads", "d", "2026-12-05T01:00:00Z")],
        { ...noSession, nowMs },
      );
    expect(cards(NOW).snoozedPickers).toEqual([asleep]);
    expect(shape(cards(NOW))).toEqual([["draft+d"]]);
    const awake = cards(Date.parse("2026-12-05T15:00:00Z"));
    expect(awake.snoozedPickers).toEqual([]);
    expect(shape(awake).flat().toSorted()).toEqual(["draft+d", "picker:ads"]);
  });

  it("leave the same bot's draft and picker cards alone, and take no draft with them", () => {
    const result = buildForkBotCards(
      [picker("ads", "t-ads", "2026-12-05T03:00:00Z")],
      items,
      [
        draft("t-ads", "d-picker", "2026-12-05T02:00:00Z"),
        draft("t-ads", "d-own", "2026-12-05T04:00:00Z"),
      ],
      noSession,
    );
    // ADS-1 is snoozed: the bot's draft, its picker with a draft, and its other ask all stay.
    expect(shape(result)).toEqual([["item:ADS-2", "draft+d-own", "picker:ads+d-picker"]]);
    expect(result.snoozed.map((entry) => entry.item.id)).toEqual(["CFO-1", "ADS-1"]);
    // Only a logged ask carries the Snooze menu, and a logged ask never carries a draft.
    const cards = result.groups.flat();
    expect(cards.filter((card) => card.kind === "item").map((card) => card.drafts)).toEqual([[]]);
  });

  it("stay off the snoozed list once answered here", () => {
    const answeredItems = new Set([forkBotItemKey(items[0]!)]);
    const result = buildForkBotCards([], items, [], { ...noSession, answeredItems });
    expect(result.snoozed.map((entry) => entry.item.id)).toEqual(["CFO-1"]);
  });
});

describe("holdForkBotCardOrder", () => {
  const card = (threadId: string, id: string) => ({
    environmentId: "env",
    botId: threadId,
    threadId,
    id,
  });
  const hold = (shown: readonly string[], cards: ReturnType<typeof card>[]) =>
    holdForkBotCardOrder(shown, cards, (entry) => entry.id);
  const ids = (groups: ReturnType<typeof card>[][]) =>
    groups.map((group) => group.map((entry) => entry.id));

  it("keeps shown cards in place, returns a card to its place, and adds new ones at the bottom", () => {
    const first = hold([], [card("a", "a1"), card("a", "a2"), card("b", "b1")]);
    expect(ids(first.groups)).toEqual([["a1", "a2"], ["b1"]]);

    // A due card for c and a new card for a would sort to the top; they go below instead.
    const next = hold(first.order, [
      card("c", "c1"),
      card("a", "a3"),
      card("a", "a1"),
      card("b", "b1"),
    ]);
    expect(ids(next.groups)).toEqual([["a1"], ["b1"], ["c1"], ["a3"]]);
    // a1 left on submit; when its send fails it comes back above b1, not at the bottom.
    const answered = hold(next.order, [card("b", "b1"), card("c", "c1"), card("a", "a3")]);
    expect(ids(answered.groups)).toEqual([["b1"], ["c1"], ["a3"]]);
    const failed = hold(answered.order, [card("a", "a1"), card("b", "b1"), card("c", "c1")]);
    expect(ids(failed.groups)).toEqual([["a1"], ["b1"], ["c1"]]);
  });
});

describe("answering a picker", () => {
  const question = { environmentId: "env", botId: "bot", requestId: "r1", questions: [] };
  afterEach(() => {
    useForkBotQuestionsSession.setState(useForkBotQuestionsSession.getInitialState());
  });

  it("hides the card at once and hands it back with the error when the answer fails", () => {
    markForkBotQuestionAnswered(question);
    expect(useForkBotQuestionsSession.getState().answeredRequests.has("env\nr1")).toBe(true);
    settleForkBotQuestion(question, "Offline");
    const state = useForkBotQuestionsSession.getState();
    expect(state.answeredRequests.has("env\nr1")).toBe(false);
    expect(state.errors.get("env\nr1")).toBe("Offline");
    expect(state.answeredBots.size).toBe(0);
  });
});

describe("answering a logged ask", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks the item's question under its id and answers with the id and the pick", () => {
    const entry = item("ads", "t-ads", "ADS-1").item;
    if (entry.kind !== "decide" || entry.question === undefined) throw new Error("not an ask");
    const question = forkBotAskQuestion({ ...entry, ...ask, kind: "decide" });
    expect(question).toMatchObject({ id: "ADS-1", header: "ADS-1", allowCustomAnswer: true });
    expect(forkBotItemAnswer("ADS-1", "A (Recommended)")).toBe("ADS-1: A (Recommended)");
    expect(forkBotItemAnswer("ADS-1", ["A", "B"])).toBe("ADS-1: A, B");
    expect(forkBotItemAnswer("ADS-1", "  in my words ")).toBe("ADS-1: in my words");
  });

  it("sends answers to one bot inside the window as one message, and each bot its own", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(1_000);
    const sent: string[] = [];
    const settled: Array<string | null> = [];
    const send = (text: string) => {
      sent.push(text);
      return Promise.resolve(text.includes("FAIL") ? "offline" : null);
    };
    const enqueue = (threadKey: string, label: string, text: string) =>
      buffer.enqueueBatched({
        kind: "answer",
        label,
        threadKey,
        text,
        send,
        settle: (error) => settled.push(error),
        restore: () => {},
      });

    enqueue("env\nt-ads", "ADS-1", "ADS-1: A");
    await vi.advanceTimersByTimeAsync(900);
    enqueue("env\nt-ads", "ADS-2", "ADS-2: B");
    enqueue("env\nt-cfo", "CFO-1", "CFO-1: FAIL");
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toEqual(["ADS-1: A\nADS-2: B", "CFO-1: FAIL"]);
    expect(settled).toEqual([null, null, "offline"]);
  });
});

describe("recommendedFirst", () => {
  it("moves the recommended option to the top and keeps the rest in order", () => {
    expect(
      recommendedFirst([{ label: "A" }, { label: "B" }, { label: "C (Recommended)" }]).map(
        (option) => option.label,
      ),
    ).toEqual(["C (Recommended)", "A", "B"]);
  });
});

describe("department grouping and filtering", () => {
  const bots = new Map<string, ForkBotDepartmentBot>([
    ["env\ncos", { id: "cos", name: "Chief of Staff", group: "Ops", lead: true }],
    ["env\nads", { id: "ads", name: "Ads", group: "Ops" }],
    ["env\nemail", { id: "email", name: "Email", group: "Comms" }],
    ["env\ncfo", { id: "cfo", name: "CFO" }],
  ]);

  it("uses the group's lead name even when the lead has no open cards, group name without a lead, and bot name or id when ungrouped", () => {
    expect(resolveForkBotDepartment({ environmentId: "env", botId: "ads" }, bots)).toEqual({
      id: "group:Ops",
      label: "Chief of Staff",
      iconBotKey: "env\ncos",
    });
    expect(resolveForkBotDepartment({ environmentId: "env", botId: "email" }, bots)).toEqual({
      id: "group:Comms",
      label: "Comms",
      iconBotKey: "env\nemail",
    });
    expect(resolveForkBotDepartment({ environmentId: "env", botId: "cfo" }, bots)).toEqual({
      id: "bot:cfo",
      label: "CFO",
      iconBotKey: "env\ncfo",
    });
    expect(resolveForkBotDepartment({ environmentId: "env", botId: "unknown" }, bots)).toEqual({
      id: "bot:unknown",
      label: "unknown",
      iconBotKey: "env\nunknown",
    });
  });

  it("counts open cards per department sorted by label and keeps an emptied selected department visible", () => {
    const cards = [
      item("email", "t-email", "EM-1"),
      item("ads", "t-ads", "ADS-1"),
      item("ads", "t-ads", "ADS-2"),
      item("cfo", "t-cfo", "CFO-1"),
    ];
    expect(buildForkBotDepartments(cards, bots)).toEqual([
      { id: "bot:cfo", label: "CFO", iconBotKey: "env\ncfo", count: 1 },
      { id: "group:Ops", label: "Chief of Staff", iconBotKey: "env\ncos", count: 2 },
      { id: "group:Comms", label: "Comms", iconBotKey: "env\nemail", count: 1 },
    ]);

    const afterLastOpsCleared = cards.filter((entry) => entry.botId !== "ads");
    expect(buildForkBotDepartments(afterLastOpsCleared, bots, "group:Ops")).toEqual([
      { id: "bot:cfo", label: "CFO", iconBotKey: "env\ncfo", count: 1 },
      { id: "group:Ops", label: "Chief of Staff", iconBotKey: "env\ncos", count: 0 },
      { id: "group:Comms", label: "Comms", iconBotKey: "env\nemail", count: 1 },
    ]);
  });

  it("filters entries by department and passes everything through when none is selected", () => {
    const entries = [
      item("ads", "t-ads", "ADS-1"),
      item("email", "t-email", "EM-1"),
      item("cfo", "t-cfo", "CFO-1"),
    ];
    expect(filterByForkBotDepartment(entries, bots, null).map((entry) => entry.item.id)).toEqual([
      "ADS-1",
      "EM-1",
      "CFO-1",
    ]);
    expect(
      filterByForkBotDepartment(entries, bots, "group:Ops").map((entry) => entry.item.id),
    ).toEqual(["ADS-1"]);
    expect(
      filterByForkBotDepartment(entries, bots, "bot:cfo").map((entry) => entry.item.id),
    ).toEqual(["CFO-1"]);
  });
});

describe("dismissing a question", () => {
  afterEach(() => {
    vi.useRealTimers();
    useForkBotQuestionsSession.setState(useForkBotQuestionsSession.getInitialState());
  });

  it("formats item and picker dismiss payloads with the dismiss text", () => {
    expect(forkBotItemDismiss("GD-2")).toBe(
      "GD-2: Dismissed (user chose not to answer; drop this item)",
    );
    expect(forkBotPickerDismissAnswers([{ id: "q1" }, { id: "q2" }])).toEqual({
      q1: FORK_BOT_DISMISS_TEXT,
      q2: FORK_BOT_DISMISS_TEXT,
    });
  });

  it("batches dismisses with answers in the undo window, hides while sending, skips followUp, and restores on failure", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);
    const first = item("ads", "t-ads", "ADS-1");
    const second = item("ads", "t-ads", "ADS-2");
    const failed = item("cfo", "t-cfo", "CFO-1");
    const sent: string[] = [];
    const send = (text: string) => {
      sent.push(text);
      return Promise.resolve(text.startsWith("CFO-1:") ? "Offline" : null);
    };

    markForkBotItemSending(first);
    markForkBotItemSending(second);
    markForkBotItemSending(failed);
    expect(useForkBotQuestionsSession.getState().sendingItems.has(forkBotItemKey(first))).toBe(
      true,
    );

    buffer.enqueueBatched({
      kind: "dismiss",
      label: first.item.id,
      threadKey: "env\nt-ads",
      text: forkBotItemDismiss(first.item.id),
      send,
      settle: (error) => settleForkBotItem(first, error, { followUp: false }),
      restore: () => restoreForkBotItem(first),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    buffer.enqueueBatched({
      kind: "answer",
      label: second.item.id,
      threadKey: "env\nt-ads",
      text: forkBotItemAnswer(second.item.id, "A"),
      send,
      settle: (error) => settleForkBotItem(second, error, { followUp: false }),
      restore: () => restoreForkBotItem(second),
    });
    buffer.enqueueBatched({
      kind: "dismiss",
      label: failed.item.id,
      threadKey: "env\nt-cfo",
      text: forkBotItemDismiss(failed.item.id),
      send,
      settle: (error) => settleForkBotItem(failed, error, { followUp: false }),
      restore: () => restoreForkBotItem(failed),
    });
    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS);

    expect(sent).toEqual([
      `ADS-1: ${FORK_BOT_DISMISS_TEXT}\nADS-2: A`,
      `CFO-1: ${FORK_BOT_DISMISS_TEXT}`,
    ]);
    const state = useForkBotQuestionsSession.getState();
    expect(state.sendingItems.size).toBe(0);
    expect(state.answeredItems.has(forkBotItemKey(first))).toBe(true);
    expect(state.answeredItems.has(forkBotItemKey(second))).toBe(true);
    expect(state.answeredItems.has(forkBotItemKey(failed))).toBe(false);
    expect(state.errors.get(forkBotItemKey(failed))).toBe("Offline");
    expect(state.answeredBots.size).toBe(0);
  });

  it("does not mark a bot as answered when dismissing a picker with followUp: false", () => {
    const question = {
      environmentId: "env",
      botId: "ads",
      requestId: "r-dismiss",
      questions: [{ header: "ADS-1" }],
    };
    markForkBotQuestionAnswered(question);
    settleForkBotQuestion(question, null, { followUp: false });
    const state = useForkBotQuestionsSession.getState();
    expect(state.answeredRequests.has("env\nr-dismiss")).toBe(true);
    expect(state.answeredBots.size).toBe(0);
  });
});

describe("submission buffer and undo", () => {
  afterEach(() => {
    vi.useRealTimers();
    useForkBotQuestionsSession.setState(useForkBotQuestionsSession.getInitialState());
  });

  it("holds logged asks and standalone cards for the 6s window before dispatching", async () => {
    vi.useFakeTimers();
    expect(FORK_BOT_UNDO_WINDOW_MS).toBe(6_000);
    const buffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);
    const dispatched: string[] = [];

    buffer.enqueueBatched({
      kind: "answer",
      label: "ADS-1",
      threadKey: "env\nt-ads",
      text: "ADS-1: A",
      send: (text) => {
        dispatched.push(`batch:${text}`);
        return Promise.resolve(null);
      },
      settle: () => {},
      restore: () => {},
    });
    buffer.enqueueStandalone({
      kind: "dismiss",
      label: "Picker",
      dispatch: () => {
        dispatched.push("standalone:picker");
      },
      restore: () => {},
    });

    await vi.advanceTimersByTimeAsync(5_999);
    expect(dispatched).toEqual([]);
    expect(buffer.getPending()).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(dispatched).toEqual(["batch:ADS-1: A", "standalone:picker"]);
    expect(buffer.getPending()).toEqual([]);
  });

  it("undoes mixed cards in LIFO order and restores session state cleanly without errors", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);
    const logged = item("ads", "t-ads", "ADS-1");
    const livePicker = {
      environmentId: "env",
      botId: "cfo",
      requestId: "req-1",
      questions: [{ header: "Budget" }],
    };
    const draftEntry = draft("t-email", "turn-1", "2026-12-05T02:00:00Z");
    const draftCardKey = forkBotDraftKey(draftEntry);
    const dispatched: string[] = [];
    const snapshots: Array<readonly ForkBotPendingUndoEntry[]> = [];
    const unsubscribe = buffer.subscribe((pending) => snapshots.push(pending));

    markForkBotItemSending(logged);
    buffer.enqueueBatched({
      kind: "answer",
      label: logged.item.id,
      threadKey: "env\nt-ads",
      text: "ADS-1: A",
      send: (text) => {
        dispatched.push(text);
        return Promise.resolve(null);
      },
      settle: (error) => settleForkBotItem(logged, error),
      restore: () => restoreForkBotItem(logged),
    });

    markForkBotQuestionAnswered(livePicker);
    buffer.enqueueStandalone({
      kind: "dismiss",
      label: "Budget",
      dispatch: () => {
        dispatched.push("picker-dismiss");
      },
      restore: () => restoreForkBotQuestion(livePicker),
    });

    markForkBotDraftsSubmitted([draftEntry], draftCardKey);
    buffer.enqueueStandalone({
      kind: "answer",
      label: "Alex",
      dispatch: () => {
        dispatched.push("draft-send");
      },
      restore: () => restoreForkBotDrafts([draftEntry], draftCardKey),
    });

    expect(buffer.getPending().map((entry) => `${entry.kind}:${entry.label}`)).toEqual([
      "answer:ADS-1",
      "dismiss:Budget",
      "answer:Alex",
    ]);

    expect(buffer.undoLatest()).toBe(true);
    expect(useForkBotQuestionsSession.getState().answeredDrafts.has(draftCardKey)).toBe(false);
    expect(useForkBotQuestionsSession.getState().errors.size).toBe(0);

    expect(buffer.undoLatest()).toBe(true);
    expect(useForkBotQuestionsSession.getState().answeredRequests.has("env\nreq-1")).toBe(false);
    expect(useForkBotQuestionsSession.getState().errors.size).toBe(0);

    expect(buffer.undoLatest()).toBe(true);
    expect(useForkBotQuestionsSession.getState().sendingItems.has(forkBotItemKey(logged))).toBe(
      false,
    );
    expect(useForkBotQuestionsSession.getState().answeredItems.has(forkBotItemKey(logged))).toBe(
      false,
    );
    expect(useForkBotQuestionsSession.getState().errors.size).toBe(0);

    expect(buffer.undoLatest()).toBe(false);
    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS * 2);
    expect(dispatched).toEqual([]);
    expect(snapshots.at(-1)).toEqual([]);
    unsubscribe();
  });

  it("handles partial and complete undo of a shared thread batch", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);
    const sent: string[] = [];
    const restored: string[] = [];
    const send = (text: string) => {
      sent.push(text);
      return Promise.resolve(null);
    };

    const firstId = buffer.enqueueBatched({
      kind: "answer",
      label: "ADS-1",
      threadKey: "env\nt-ads",
      text: "ADS-1: A",
      send,
      settle: () => {},
      restore: () => restored.push("ADS-1"),
    });
    const secondId = buffer.enqueueBatched({
      kind: "answer",
      label: "ADS-2",
      threadKey: "env\nt-ads",
      text: "ADS-2: B",
      send,
      settle: () => {},
      restore: () => restored.push("ADS-2"),
    });

    expect(buffer.undo(secondId)).toBe(true);
    expect(restored).toEqual(["ADS-2"]);
    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS);
    expect(sent).toEqual(["ADS-1: A"]);
    expect(buffer.undo(firstId)).toBe(false);

    // Undoing every item in a batch clears its timer so nothing sends.
    const thirdId = buffer.enqueueBatched({
      kind: "answer",
      label: "ADS-3",
      threadKey: "env\nt-ads",
      text: "ADS-3: C",
      send,
      settle: () => {},
      restore: () => restored.push("ADS-3"),
    });
    const fourthId = buffer.enqueueBatched({
      kind: "dismiss",
      label: "ADS-4",
      threadKey: "env\nt-ads",
      text: forkBotItemDismiss("ADS-4"),
      send,
      settle: () => {},
      restore: () => restored.push("ADS-4"),
    });
    expect(buffer.undo(fourthId)).toBe(true);
    expect(buffer.undo(thirdId)).toBe(true);
    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS);
    expect(sent).toEqual(["ADS-1: A"]);
    expect(restored).toEqual(["ADS-2", "ADS-4", "ADS-3"]);
  });

  it("returns false and does not restore when undoing an already-dispatched entry", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(1_000);
    const restore = vi.fn();
    const dispatch = vi.fn();

    const id = buffer.enqueueStandalone({
      kind: "answer",
      label: "Pick",
      dispatch,
      restore,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(buffer.undo(id)).toBe(false);
    expect(buffer.undoLatest()).toBe(false);
    expect(restore).not.toHaveBeenCalled();
  });

  it("flushAll dispatches all pending work immediately and prevents double-dispatch", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);
    const sent: string[] = [];
    const settled: Array<string | null> = [];
    const standaloneDispatch = vi.fn();
    const listener = vi.fn();
    buffer.subscribe(listener);

    buffer.enqueueBatched({
      kind: "answer",
      label: "ADS-1",
      threadKey: "env\nt-ads",
      text: "ADS-1: A",
      send: (text) => {
        sent.push(text);
        return Promise.resolve(null);
      },
      settle: (error) => settled.push(error),
      restore: () => {},
    });
    buffer.enqueueStandalone({
      kind: "answer",
      label: "Pick",
      dispatch: standaloneDispatch,
      restore: () => {},
    });

    buffer.flushAll();
    await Promise.resolve();
    expect(buffer.getPending()).toEqual([]);
    expect(listener).toHaveBeenLastCalledWith([]);
    expect(sent).toEqual(["ADS-1: A"]);
    expect(settled).toEqual([null]);
    expect(standaloneDispatch).toHaveBeenCalledTimes(1);

    // Repeating flushAll or advancing past the original window must not dispatch again.
    buffer.flushAll();
    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS * 2);
    expect(sent).toEqual(["ADS-1: A"]);
    expect(standaloneDispatch).toHaveBeenCalledTimes(1);
  });
});

describe("undo keyboard guards", () => {
  const keyEvent = (overrides: Partial<Parameters<typeof isForkBotUndoShortcut>[0]> = {}) => ({
    key: "z",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    isComposing: false,
    repeat: false,
    ...overrides,
  });

  it("matches Cmd+Z on macOS and Ctrl+Z elsewhere, rejecting modified or synthetic repeats", () => {
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true }), true)).toBe(true);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, key: "Z" }), true)).toBe(true);
    expect(isForkBotUndoShortcut(keyEvent({ ctrlKey: true }), true)).toBe(false);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, ctrlKey: true }), true)).toBe(false);

    expect(isForkBotUndoShortcut(keyEvent({ ctrlKey: true }), false)).toBe(true);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true }), false)).toBe(false);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, ctrlKey: true }), false)).toBe(false);

    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, shiftKey: true }), true)).toBe(false);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, altKey: true }), true)).toBe(false);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, repeat: true }), true)).toBe(false);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, isComposing: true }), true)).toBe(false);
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, defaultPrevented: true }), true)).toBe(
      false,
    );
    expect(isForkBotUndoShortcut(keyEvent({ metaKey: true, key: "x" }), true)).toBe(false);
  });

  it("yields to editable fields only when they hold text", () => {
    expect(hasEditableTextFocus(null)).toBe(false);
    expect(hasEditableTextFocus({ tagName: "BODY" })).toBe(false);
    expect(hasEditableTextFocus({ tagName: "BUTTON", textContent: "Submit" })).toBe(false);

    expect(hasEditableTextFocus({ tagName: "TEXTAREA", value: "" })).toBe(false);
    expect(hasEditableTextFocus({ tagName: "TEXTAREA", value: "draft" })).toBe(true);
    expect(hasEditableTextFocus({ tagName: "TEXTAREA", value: "draft", readOnly: true })).toBe(
      false,
    );
    expect(hasEditableTextFocus({ tagName: "TEXTAREA", value: "draft", disabled: true })).toBe(
      false,
    );

    expect(hasEditableTextFocus({ tagName: "INPUT", type: "text", value: "" })).toBe(false);
    expect(hasEditableTextFocus({ tagName: "INPUT", type: "text", value: "abc" })).toBe(true);
    expect(hasEditableTextFocus({ tagName: "INPUT", type: "search", value: "abc" })).toBe(true);
    expect(
      hasEditableTextFocus({ tagName: "INPUT", type: "text", value: "abc", readOnly: true }),
    ).toBe(false);
    expect(
      hasEditableTextFocus({ tagName: "INPUT", type: "text", value: "abc", disabled: true }),
    ).toBe(false);
    expect(hasEditableTextFocus({ tagName: "INPUT", type: "checkbox", value: "on" })).toBe(false);
    expect(hasEditableTextFocus({ tagName: "INPUT", type: "radio", value: "on" })).toBe(false);
    expect(hasEditableTextFocus({ tagName: "INPUT", type: "button", value: "Go" })).toBe(false);
    expect(hasEditableTextFocus({ tagName: "INPUT", type: "submit", value: "Go" })).toBe(false);

    expect(
      hasEditableTextFocus({ tagName: "DIV", isContentEditable: true, textContent: "   " }),
    ).toBe(false);
    expect(
      hasEditableTextFocus({ tagName: "DIV", isContentEditable: true, textContent: "hello" }),
    ).toBe(true);
    expect(
      hasEditableTextFocus({
        tagName: "SPAN",
        isContentEditable: true,
        textContent: "",
        parentElement: { tagName: "DIV", isContentEditable: true, textContent: "outer text" },
      }),
    ).toBe(true);
    expect(
      hasEditableTextFocus({ tagName: "DIV", contentEditable: "false", textContent: "hello" }),
    ).toBe(false);
  });
});

describe("draft clarification choices", () => {
  afterEach(() => {
    vi.useRealTimers();
    useForkBotQuestionsSession.setState(useForkBotQuestionsSession.getInitialState());
  });

  it("checks readiness for every draft decision state", () => {
    expect(isForkBotDraftChoiceReady({ text: "Hi", decision: null, clarification: "" })).toBe(
      false,
    );
    expect(isForkBotDraftChoiceReady({ text: "   ", decision: "send", clarification: "" })).toBe(
      false,
    );
    expect(isForkBotDraftChoiceReady({ text: "Hi", decision: "send", clarification: "" })).toBe(
      true,
    );
    expect(isForkBotDraftChoiceReady({ text: "", decision: "discard", clarification: "" })).toBe(
      true,
    );
    expect(isForkBotDraftChoiceReady({ text: "Hi", decision: "clarify", clarification: "" })).toBe(
      false,
    );
    expect(
      isForkBotDraftChoiceReady({ text: "Hi", decision: "clarify", clarification: "   \n\t " }),
    ).toBe(false);
    expect(
      isForkBotDraftChoiceReady({
        text: "Hi",
        decision: "clarify",
        clarification: "Ask about Friday instead",
      }),
    ).toBe(true);
  });

  it("persists clarify decision and text across submit and undo, and resets when Comma updates draft text", () => {
    const entry = draft("t-email", "turn-draft", "2026-12-05T02:00:00Z");
    const cardKey = forkBotDraftKey(entry);

    expect(forkBotDraftChoice(useForkBotQuestionsSession.getState().draftChoices, entry)).toEqual({
      text: "Running late",
      decision: null,
      clarification: "",
    });

    setForkBotDraftChoice(entry, {
      decision: "clarify",
      clarification: "Check if Tuesday works instead",
    });
    markForkBotDraftsSubmitted([entry], cardKey);
    expect(useForkBotQuestionsSession.getState().answeredDrafts.has(cardKey)).toBe(true);

    restoreForkBotDrafts([entry], cardKey);
    expect(useForkBotQuestionsSession.getState().answeredDrafts.has(cardKey)).toBe(false);
    expect(
      forkBotDraftChoice(useForkBotQuestionsSession.getState().draftChoices, entry),
    ).toMatchObject({
      text: "Running late",
      decision: "clarify",
      clarification: "Check if Tuesday works instead",
    });

    const editedInComma = { ...entry, text: "Updated in Comma" };
    expect(
      forkBotDraftChoice(useForkBotQuestionsSession.getState().draftChoices, editedInComma),
    ).toEqual({
      text: "Updated in Comma",
      decision: null,
      clarification: "",
    });
  });

  it("formats clarification messages across platforms, qualifiers, fallbacks, and trimming", () => {
    expect(
      forkBotDraftClarificationMessage(
        { recipientName: "Alex Rivera", platform: "imessage" },
        "  Wait until she confirms  ",
      ),
    ).toBe("Draft to Alex Rivera (iMessage) — do not send yet: Wait until she confirms");

    expect(
      forkBotDraftClarificationMessage(
        {
          recipientName: "Sam",
          platform: "gmail",
          subject: "Q4 Contract",
          note: "follow-up",
        },
        "Lower the quote by 10%",
      ),
    ).toBe(
      "Draft to Sam (Gmail, follow-up, Q4 Contract) — do not send yet: Lower the quote by 10%",
    );

    expect(
      forkBotDraftClarificationMessage(
        { recipientName: " #ops ", platform: "slack" },
        "Mention the rollback window",
      ),
    ).toBe("Draft to #ops (Slack) — do not send yet: Mention the rollback window");

    expect(
      forkBotDraftClarificationMessage(
        { recipientName: "  ", recipientAddress: "alex@example.com", platform: "signal" },
        "Hold off",
      ),
    ).toBe("Draft to alex@example.com (signal) — do not send yet: Hold off");

    expect(
      forkBotDraftClarificationMessage(
        { recipientName: "", recipientAddress: "  ", platform: "  " },
        "Clarify recipient",
      ),
    ).toBe("Draft to recipient — do not send yet: Clarify recipient");
  });

  it("holds clarify draft submissions in the 6s undo window, restores cleanly on undo, and flushes on flushAll", async () => {
    vi.useFakeTimers();
    const buffer = createForkBotSubmissionBuffer(FORK_BOT_UNDO_WINDOW_MS);
    const entry = draft("t-email", "turn-clarify", "2026-12-05T02:00:00Z");
    const cardKey = forkBotDraftKey(entry);
    const dispatch = vi.fn();

    setForkBotDraftChoice(entry, {
      decision: "clarify",
      clarification: "Make it friendlier",
    });
    markForkBotDraftsSubmitted([entry], cardKey);
    buffer.enqueueStandalone({
      kind: "clarify",
      label: "Alex",
      dispatch,
      restore: () => restoreForkBotDrafts([entry], cardKey),
    });

    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS - 1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(buffer.getPending()).toEqual([{ id: "1", kind: "clarify", label: "Alex" }]);

    expect(buffer.undoLatest()).toBe(true);
    expect(useForkBotQuestionsSession.getState().answeredDrafts.has(cardKey)).toBe(false);
    expect(
      forkBotDraftChoice(useForkBotQuestionsSession.getState().draftChoices, entry),
    ).toMatchObject({
      decision: "clarify",
      clarification: "Make it friendlier",
    });

    await vi.advanceTimersByTimeAsync(FORK_BOT_UNDO_WINDOW_MS);
    expect(dispatch).not.toHaveBeenCalled();

    markForkBotDraftsSubmitted([entry], cardKey);
    buffer.enqueueStandalone({
      kind: "clarify",
      label: "Alex",
      dispatch,
      restore: () => restoreForkBotDrafts([entry], cardKey),
    });
    buffer.flushAll();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(buffer.getPending()).toEqual([]);

    markForkBotDraftClarified({ environmentId: "env", botId: "email", recipientName: "Alex" });
    expect(useForkBotQuestionsSession.getState().answeredBots.get("env\nemail")).toEqual({
      header: "Alex",
    });
  });
});
