import type { ForkBotItem } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildForkBotCards,
  buildForkBotDepartments,
  createForkBotAnswerBatcher,
  filterByForkBotDepartment,
  FORK_BOT_DISMISS_TEXT,
  forkBotAskQuestion,
  type ForkBotDepartmentBot,
  forkBotItemAnswer,
  forkBotItemDismiss,
  forkBotItemKey,
  forkBotPickerDismissAnswers,
  holdForkBotCardOrder,
  markForkBotItemSending,
  markForkBotQuestionAnswered,
  pickerNamesItem,
  recommendedFirst,
  resolveForkBotDepartment,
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

  it("asks only decides that carry a question, counts older ones, and leaves do items out", () => {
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
    expect(shape(result)).toEqual([["item:ADS-1"]]);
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
    const queue = createForkBotAnswerBatcher(1_000);
    const sent: string[] = [];
    const settled: Array<string | null> = [];
    const send = (text: string) => {
      sent.push(text);
      return Promise.resolve(text.includes("FAIL") ? "offline" : null);
    };
    const answer = (text: string) => ({
      text,
      settle: (error: string | null) => settled.push(error),
    });
    queue("env\nt-ads", answer("ADS-1: A"), send);
    await vi.advanceTimersByTimeAsync(900);
    queue("env\nt-ads", answer("ADS-2: B"), send);
    queue("env\nt-cfo", answer("CFO-1: FAIL"), send);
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

  it("batches dismisses with answers in the 4s window, hides while sending, skips followUp, and restores on failure", async () => {
    vi.useFakeTimers();
    const queue = createForkBotAnswerBatcher(4_000);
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

    queue(
      "env\nt-ads",
      {
        text: forkBotItemDismiss(first.item.id),
        settle: (error) => settleForkBotItem(first, error, { followUp: false }),
      },
      send,
    );
    await vi.advanceTimersByTimeAsync(2_000);
    queue(
      "env\nt-ads",
      {
        text: forkBotItemAnswer(second.item.id, "A"),
        settle: (error) => settleForkBotItem(second, error, { followUp: false }),
      },
      send,
    );
    queue(
      "env\nt-cfo",
      {
        text: forkBotItemDismiss(failed.item.id),
        settle: (error) => settleForkBotItem(failed, error, { followUp: false }),
      },
      send,
    );
    await vi.advanceTimersByTimeAsync(4_000);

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
