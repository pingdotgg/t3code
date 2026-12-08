import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  type ForkBotReport,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type BotThread,
  botAsks,
  botAsksDue,
  botNotice,
  botOwed,
  botRowOwed,
  botReplied,
  forkBotSessionTargets,
  resolveBotsSection,
  botRowAsks,
  botRowState,
  splitBotThreads,
} from "./Sidebar.forkBots.logic";
import { createSidebarSortingStrategy } from "./Sidebar.drag";
import {
  resolveSidebarDropTarget,
  sidebarListItemId,
  sidebarMarkerId,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
} from "./Sidebar.logic";

const environmentId = EnvironmentId.make("env");
const completedAt = "2026-11-23T10:05:00.000Z";

function bot(title: string, overrides: Partial<BotThread> = {}): BotThread {
  return {
    environmentId,
    id: ThreadId.make(title),
    title,
    botId: title.toLowerCase(),
    settledOverride: null,
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    interactionMode: "default",
    runtime: null,
    lastVisitedAt: completedAt,
    latestRun: {
      runId: "run" as never,
      status: "completed",
      assistantMessageId: null,
      requestedAt: "2026-11-23T10:00:00.000Z",
      startedAt: "2026-11-23T10:00:00.000Z",
      completedAt,
    },
    ...overrides,
  } as BotThread;
}

const report = (asks: number, due = false): ForkBotReport => ({
  asks,
  status: "status",
  due,
  reportedAt: completedAt,
});
const failedRun = { ...bot("x").latestRun!, status: "failed" as const };
const runtimeRunning = {
  status: "running" as const,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: completedAt,
};
const failed = bot("Failed", { latestRun: failedRun });
const asks = bot("Asks", { botReport: report(2) });
const quiet = bot("Quiet");
const settled = bot("Settled", { settledOverride: "settled", botReport: report(5) });
const working = bot("Working", { runtime: runtimeRunning });
const keyOf = (thread: BotThread) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
const titles = (section: ReturnType<typeof resolveBotsSection<BotThread>>) =>
  section.rows.map(({ thread, dimmed }) => `${thread.title}${dimmed ? " (dim)" : ""}`);
const all = [working, settled, failed, asks, quiet];
const closed = { expanded: true, showAll: false, routeThreadKey: null };

describe("botRowState", () => {
  it("shows one signal: asking, then failed, then running, then asks, else quiet", () => {
    const asking = bot("Asking", {
      hasPendingUserInput: true,
      latestRun: failedRun,
      runtime: runtimeRunning,
      botReport: report(3),
    });
    expect(botRowState(asking)).toBe("asking");
    expect(botRowState(bot("F", { latestRun: failedRun, botReport: report(3) }))).toBe("failed");
    expect(botRowState(bot("W", { runtime: runtimeRunning, botReport: report(3) }))).toBe(
      "working",
    );
    expect(botRowState(asks)).toBe("asks");
    expect(botRowState(quiet)).toBe("quiet");
  });

  it("badges asks only when nothing outranks them in the slot", () => {
    const waiting = bot("Waiting", { hasPendingUserInput: true, botReport: report(3) });
    expect(botRowAsks(botRowState(waiting), waiting)).toBe(0);
    const failing = bot("Failing", { latestRun: failedRun, botReport: report(3) });
    expect(botRowAsks(botRowState(failing), failing)).toBe(0);
    expect(botRowAsks(botRowState(asks), asks)).toBe(botAsks(asks));
  });

  it("no longer lights up for a completed or unread run", () => {
    expect(botRowState(bot("Unread", { lastVisitedAt: "2026-11-23T09:00:00.000Z" }))).toBe("quiet");
  });

  it("lights nothing for a run another bot started", () => {
    expect(botRowState(bot("F", { latestRun: failedRun, latestRunAgentSent: true }))).toBe("quiet");
    expect(botRowState(bot("W", { runtime: runtimeRunning, latestRunAgentSent: true }))).toBe(
      "quiet",
    );
    // Its own asks still show, and a question it puts to the user still comes first.
    expect(
      botRowState(
        bot("A", { latestRunAgentSent: true, latestRun: failedRun, botReport: report(1) }),
      ),
    ).toBe("asks");
    expect(botRowState(bot("Q", { latestRunAgentSent: true, hasPendingUserInput: true }))).toBe(
      "asking",
    );
  });

  it("is quiet once settled, whatever it last reported", () => {
    expect(botRowState(settled)).toBe("quiet");
    expect(botRowState(bot("S", { settledOverride: "settled", latestRun: failedRun }))).toBe(
      "quiet",
    );
  });
});

describe("owed", () => {
  const owing = bot("Inbox Watch", { botReport: { ...report(0, true), owed: 5 } });

  it("asks for the user with only owed items, and shows them apart from asks", () => {
    expect(botRowState(owing)).toBe("asks");
    expect(botRowAsks("asks", owing)).toBe(0);
    expect(botRowOwed("asks", owing)).toBe(5);
    expect(botAsksDue(owing)).toBe(true);
  });

  it("shows nothing owed while another state holds the row, or once settled", () => {
    expect(botRowOwed("working", owing)).toBe(0);
    expect(botOwed({ ...owing, settledOverride: "settled" })).toBe(0);
  });

  it("sums a collapsed group's owed apart from its asks", () => {
    const section = resolveBotsSection([owing, bot("Bookings", { botReport: report(2) })], {
      ...closed,
      grouping: () => ({ group: "Ops" }),
    });
    const header = section.entries.find((entry) => entry.kind === "group-header");
    expect(header).toMatchObject({ group: { asks: 2, owed: 5, due: true } });
  });
});

describe("botAsks", () => {
  it("reads the asks the bot reported, never a count in its title", () => {
    expect(botAsks(bot("Needs you", { botReport: report(4) }))).toBe(4);
    expect(botAsks(bot("Needs you · 81", { botReport: report(0) }))).toBe(0);
    expect(botAsks(bot("Needs you · 81"))).toBe(0);
  });

  it("counts nothing on a settled helper thread", () => {
    expect(botAsks(settled)).toBe(0);
  });
});

describe("botNotice", () => {
  it("dots only a bot asking or failed; asks show as a count instead", () => {
    const of = (thread: BotThread) => botNotice(botRowState(thread));
    expect(of(failed)).toBe("failed");
    expect(of(bot("Asking", { hasPendingUserInput: true }))).toBe("asking");
    expect(of(asks)).toBeNull();
    expect(of(settled)).toBeNull();
    expect(of(working)).toBeNull();
  });
});

describe("a bot waiting on the user", () => {
  const asking = bot("Zz Asking", {
    hasPendingUserInput: true,
    latestRun: { ...bot("x").latestRun!, status: "waiting", completedAt: null },
  });
  const approval = bot("Zz Approval", { hasPendingApprovals: true });

  it("is asking, not quiet, whether it waits on input or an approval", () => {
    expect(botRowState(asking)).toBe("asking");
    expect(botRowState(approval)).toBe("asking");
  });

  it("is listed first, undimmed, counted, and first in the dock", () => {
    const section = resolveBotsSection([...all, asking], closed);
    expect(section.rows[0]).toMatchObject({ thread: asking, state: "asking", dimmed: false });
    expect(section.needsYouCount).toBe(3);
    expect(resolveBotsSection([...all, asking], { ...closed, expanded: false }).needsYou[0]).toBe(
      asking,
    );
  });
});

describe("resolveBotsSection", () => {
  it("lists only bots that need the user, counts them, and flags a working bot", () => {
    const section = resolveBotsSection(all, closed);
    expect(titles(section)).toEqual(["Asks", "Failed"]);
    expect(section.needsYouCount).toBe(2);
    expect(section.working).toBe(true);
  });

  it("reveals quiet bots dimmed and working bots lit under show all", () => {
    expect(titles(resolveBotsSection(all, { ...closed, showAll: true }))).toEqual([
      "Asks",
      "Failed",
      "Quiet (dim)",
      "Settled (dim)",
      "Working",
    ]);
  });

  it("lists every bot that needs the user for the collapsed dock, even with no rows shown", () => {
    const section = resolveBotsSection(all, { ...closed, expanded: false });
    expect(section.rows).toEqual([]);
    expect(section.needsYou.map((thread) => thread.title)).toEqual(["Asks", "Failed"]);
  });

  it("gives each row the state its one status slot shows", () => {
    const states = resolveBotsSection(all, { ...closed, showAll: true }).rows.map(
      ({ thread, state }) => [thread.title, state],
    );
    expect(states).toEqual([
      ["Asks", "asks"],
      ["Failed", "failed"],
      ["Quiet", "quiet"],
      ["Settled", "quiet"],
      ["Working", "working"],
    ]);
  });

  it("keeps the routed bot visible while hidden or collapsed", () => {
    expect(titles(resolveBotsSection(all, { ...closed, routeThreadKey: keyOf(settled) }))).toEqual([
      "Asks",
      "Failed",
      "Settled (dim)",
    ]);
    expect(
      titles(
        resolveBotsSection(all, { ...closed, expanded: false, routeThreadKey: keyOf(working) }),
      ),
    ).toEqual(["Working"]);
  });

  it("collapses to its header when no bot needs the user", () => {
    const section = resolveBotsSection([settled, working], closed);
    expect(section.rows).toEqual([]);
    expect(section.needsYouCount).toBe(0);
  });
});

describe("bot groups", () => {
  const lead = bot("UW27", { botReport: report(1) });
  const bookings = bot("Bookings", { botReport: report(8, true) });
  const marketing = bot("Marketing", { settledOverride: "settled", botReport: report(6) });
  const organizer = bot("Expense Organizer", { botReport: report(3) });
  const reconciler = bot("Expense Reconciliation", { settledOverride: "settled" });
  const grouping = (thread: BotThread) =>
    thread === lead
      ? { group: "UW27", lead: true }
      : thread === bookings || thread === marketing
        ? { group: "UW27" }
        : thread === organizer || thread === reconciler
          ? { group: "Finance" }
          : null;
  const threads = [lead, bookings, marketing, organizer, reconciler, asks];
  const shape = (section: ReturnType<typeof resolveBotsSection<BotThread>>) =>
    section.entries.map((entry) =>
      entry.kind === "group-header"
        ? `[${entry.group.name}]`
        : entry.kind === "owned"
          ? `${entry.underMember ? "    " : "  "}- ${entry.thread.title}`
          : `${entry.row.inGroup ? "  " : ""}${entry.row.group ? `<${entry.row.group.name}> ` : ""}${entry.row.thread.title}`,
    );

  it("collapses each group to one row that sums its members' asks, skipping settled helpers", () => {
    const section = resolveBotsSection(threads, { ...closed, grouping });
    expect(shape(section)).toEqual(["Asks", "[Finance]", "<UW27> UW27"]);
    const uw27 = section.rows.find((row) => row.group)!.group!;
    expect(uw27).toMatchObject({ asks: 9, due: true, open: false, notices: [] });
    expect(section.needsYouCount).toBe(4);
    const finance = section.entries.find((entry) => entry.kind === "group-header");
    expect(finance).toMatchObject({ group: { asks: 3, due: false } });
  });

  it("dots a collapsed group for a member asking or failed, and dims it when all are quiet", () => {
    const failing = bot("Expense Organizer", { latestRun: failedRun });
    const section = resolveBotsSection([lead, failing, reconciler], {
      ...closed,
      showAll: true,
      grouping: (thread) => (thread === lead ? null : { group: "Finance" }),
    });
    const header = section.entries.find((entry) => entry.kind === "group-header");
    expect(header).toMatchObject({ group: { notices: ["failed"], asks: 0 } });
    const leadRow = resolveBotsSection([bot("Lead"), reconciler], {
      ...closed,
      showAll: true,
      grouping: (thread) => ({ group: "Finance", lead: thread !== reconciler }),
    }).rows[0];
    expect(leadRow).toMatchObject({ dimmed: true, group: { asks: 0 } });
  });

  it("indents an open group's members under its lead or header", () => {
    const section = resolveBotsSection(threads, {
      ...closed,
      showAll: true,
      grouping,
      expandedGroups: new Set(["UW27", "Finance"]),
    });
    expect(shape(section)).toEqual([
      "Asks",
      "[Finance]",
      "  Expense Organizer",
      "  Expense Reconciliation",
      "<UW27> UW27",
      "  Bookings",
      "  Marketing",
    ]);
  });

  it("lines an ungrouped bot up with a leadless group, so the group never reads as its child", () => {
    const doctor = bot("Bot Doctor", { hasPendingUserInput: true, botReport: report(9) });
    const asking = bot("Expense Organizer", { hasPendingUserInput: true, botReport: report(4) });
    const section = resolveBotsSection([doctor, asking, reconciler], {
      ...closed,
      grouping: (thread) => (thread === doctor ? null : { group: "Finance" }),
      expandedGroups: new Set(["Finance"]),
    });
    expect(shape(section)).toEqual(["Bot Doctor", "[Finance]", "  Expense Organizer"]);
    const [doctorRow, organizerRow] = section.rows;
    expect(doctorRow).toMatchObject({ inGroup: false, gutter: true });
    expect(organizerRow).toMatchObject({ inGroup: true, gutter: false });
    expect(resolveBotsSection([doctor], closed).rows[0]?.gutter).toBe(false);
  });

  it("keeps the live lead thread as the group row when a settled helper shares its bot", () => {
    const helper = bot("Briefing sweep of sources", { settledOverride: "settled" });
    const section = resolveBotsSection([helper, lead, bookings], {
      ...closed,
      grouping: (thread) =>
        thread === bookings ? { group: "UW27" } : { group: "UW27", lead: true },
    });
    expect(section.rows[0]?.thread).toBe(lead);
  });

  it("names a group row after its lead bot, and a leadless group after the group", () => {
    const section = resolveBotsSection([lead, bookings, organizer], {
      ...closed,
      grouping: (thread) =>
        thread === lead
          ? { name: "Umbrella Weekend", group: "UW27", lead: true }
          : thread === bookings
            ? { name: "Bookings", group: "UW27" }
            : { name: "Expense Organizer", group: "Finance" },
    });
    expect(
      section.entries.map((entry) =>
        entry.kind === "row"
          ? entry.row.group?.label
          : entry.kind === "group-header"
            ? entry.group.label
            : null,
      ),
    ).toEqual(["Finance", "Umbrella Weekend"]);
  });

  it("sorts a led group by the lead's name it shows, not by the group's", () => {
    const cfo = bot("CFO", { botReport: report(2) });
    const dispatch = bot("Dispatch", { botReport: report(1) });
    const section = resolveBotsSection([dispatch, cfo], {
      ...closed,
      grouping: (thread) => (thread === cfo ? { name: "CFO", group: "Finance", lead: true } : null),
    });
    expect(
      section.entries.map((entry) =>
        entry.kind === "row" ? (entry.row.group?.label ?? entry.row.thread.title) : "",
      ),
    ).toEqual(["CFO", "Dispatch"]);
  });

  it("shows one open group's quiet members on its own toggle, until the section's Show all takes over", () => {
    const open = { ...closed, grouping, expandedGroups: new Set(["UW27", "Finance"]) };
    // Marketing is settled, so quiet: hidden, and the lead's row offers to show it.
    const hidden = resolveBotsSection(threads, open);
    expect(shape(hidden)).toEqual([
      "Asks",
      "[Finance]",
      "  Expense Organizer",
      "<UW27> UW27",
      "  Bookings",
    ]);
    expect(hidden.rows.find((row) => row.group)?.group).toMatchObject({
      canReveal: true,
      revealed: false,
    });
    const revealed = resolveBotsSection(threads, { ...open, revealedGroups: new Set(["UW27"]) });
    expect(shape(revealed)).toEqual([
      "Asks",
      "[Finance]",
      "  Expense Organizer",
      "<UW27> UW27",
      "  Bookings",
      "  Marketing",
    ]);
    expect(revealed.rows.find((row) => row.thread === marketing)).toMatchObject({ dimmed: true });
    // Only that group: Finance's quiet Reconciliation stays hidden.
    expect(shape(revealed)).not.toContain("  Expense Reconciliation");
    // Show all reveals everything and the per-group toggles step aside.
    const all = resolveBotsSection(threads, {
      ...open,
      showAll: true,
      revealedGroups: new Set(["UW27"]),
    });
    expect(shape(all)).toContain("  Expense Reconciliation");
    expect(all.rows.find((row) => row.group)?.group).toMatchObject({
      canReveal: false,
      revealed: false,
    });
    // A closed group, or one with nothing hidden, offers no toggle.
    expect(
      resolveBotsSection(threads, { ...closed, grouping }).rows.find((row) => row.group)?.group
        ?.canReveal,
    ).toBe(false);
  });

  it("hides a quiet group until Show all, and draws no groups while the section is collapsed", () => {
    const quiet = resolveBotsSection([marketing, reconciler], { ...closed, grouping });
    expect(quiet.entries).toEqual([]);
    const folded = resolveBotsSection(threads, {
      ...closed,
      expanded: false,
      routeThreadKey: keyOf(bookings),
      grouping,
    });
    expect(shape(folded)).toEqual(["Bookings"]);
  });

  it("nests owned threads under the bot row that lists them, and nowhere it does not", () => {
    const quiet = bot("Quiet");
    const task = (title: string) => bot(title, { botId: null });
    const owned = new Map([
      [keyOf(lead), [task("Lineup")]],
      [keyOf(bookings), [task("Avails")]],
      [keyOf(reconciler), [task("Receipts")]],
      [keyOf(quiet), [task("Draft")]],
    ]);
    const all = [...threads, quiet];
    const closedGroups = resolveBotsSection(all, { ...closed, grouping, owned });
    expect(shape(closedGroups)).toEqual([
      "Asks",
      "[Finance]",
      "Quiet",
      "  - Draft",
      "<UW27> UW27",
      "  - Lineup",
    ]);
    expect(closedGroups.nested.map((thread) => thread.title)).toEqual(["Draft", "Lineup"]);

    const openGroups = resolveBotsSection(all, {
      ...closed,
      grouping,
      owned,
      expandedGroups: new Set(["UW27", "Finance"]),
    });
    expect(shape(openGroups)).toEqual(
      expect.arrayContaining([
        "  Bookings",
        "    - Avails",
        "  Expense Reconciliation",
        "    - Receipts",
      ]),
    );

    const collapsed = resolveBotsSection(all, { ...closed, expanded: false, grouping, owned });
    expect(collapsed.nested).toEqual([]);
  });
});

describe("splitBotThreads", () => {
  it("takes settled and pinned bots out of every other section", () => {
    const pinned = { ...bot("Pinned"), pinnedAt: completedAt };
    const plainSettled = { ...bot("Plain", { settledOverride: "settled" }), botId: null };
    const { bots, others } = splitBotThreads([settled, pinned, plainSettled]);
    expect(bots).toEqual([settled, pinned]);
    expect(others).toEqual([plainSettled]);
  });
});

describe("bots block while dragging", () => {
  const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
  const row = (key: string, section: SidebarSection): SidebarListItem => ({
    kind: "thread",
    key,
    section,
  });
  const items = [
    marker("bots-header"),
    row("bot", "bots"),
    marker("bots-end"),
    marker("pinned-header"),
    row("pinned", "pinned"),
    marker("pinned-divider"),
    marker("active-placeholder"),
    row("active", "active"),
    row("other", "active"),
    marker("settled-header"),
    marker("settled-placeholder"),
  ];

  it("takes no drops and keeps bot rows out of the pinned order", () => {
    expect(resolveSidebarDropTarget(items, "active", "bot")).toBeNull();
    expect(resolveSidebarDropTarget(items, "active", "bots-header")).toBeNull();
    expect(resolveSidebarDropTarget(items, "active", "bots-end")).toBeNull();
    expect(resolveSidebarDropTarget(items, "active", "pinned")).toMatchObject({
      section: "pinned",
      pinnedOrder: ["active", "pinned"],
    });
  });

  it("holds the bots block in place while a row moves to Pinned", () => {
    let top = 0;
    const rects = items.map((item) => {
      const height = item.kind === "thread" ? (item.section === "bots" ? 54 : 82) : 32;
      const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
      top += height + 1;
      return rect;
    });
    const strategy = createSidebarSortingStrategy({
      items,
      settledOrder: [],
      settledExpanded: false,
    });
    const activeIndex = items.findIndex((item) => sidebarListItemId(item) === "active");
    const args = {
      activeIndex,
      overIndex: items.findIndex((item) => sidebarListItemId(item) === "pinned"),
      activeNodeRect: rects[activeIndex]!,
      rects,
    };
    const transform = (id: string) =>
      strategy({ ...args, index: items.findIndex((item) => sidebarListItemId(item) === id) });
    expect(transform(sidebarMarkerId("bots-header"))).toMatchObject({ y: 0, scaleY: 1 });
    expect(transform("bot")).toMatchObject({ y: 0, scaleY: 1 });
    expect(transform(sidebarMarkerId("bots-end"))).toMatchObject({ y: 0, scaleY: 1 });
    expect(transform("pinned")?.y).toBeGreaterThan(0);
  });
});

describe("forkBotSessionTargets", () => {
  it("picks one thread per bot, its live thread over a settled helper, and skips plain threads", () => {
    const helper = bot("Helper", { botId: "cfo", settledOverride: "settled" });
    const live = bot("CFO", { botId: "cfo" });
    const doctor = bot("Doctor", { botId: "bot-doctor" });
    const plain = bot("Plain", { botId: null });
    expect(forkBotSessionTargets([helper, doctor, live, plain])).toEqual([live, doctor]);
  });
});

describe("replied", () => {
  const reply = (completedAt: string) => ({
    botReply: { runId: "run:user", messageId: "message:answer", completedAt },
  });
  const visited = "2026-11-23T10:05:00.000Z";
  const answered = bot("Ops Watch", {
    lastVisitedAt: visited,
    ...reply("2026-11-23T11:00:00.000Z"),
  });

  it("lights when the bot answered a run the user started after their last visit", () => {
    expect(botReplied(answered)).toBe(true);
    expect(botRowState(answered)).toBe("replied");
  });

  it("clears on a visit after the reply, and stays quiet once settled", () => {
    expect(botReplied({ ...answered, lastVisitedAt: "2026-11-23T12:00:00.000Z" })).toBe(false);
    expect(botReplied({ ...answered, settledOverride: "settled" })).toBe(false);
  });

  it("stays lit when a later run another bot started lands", () => {
    const later = {
      ...answered,
      latestRunAgentSent: true,
      latestRun: { ...answered.latestRun!, completedAt: "2026-11-23T13:00:00.000Z" },
    };
    expect(botRowState(later)).toBe("replied");
  });

  it("ranks just below asking, above failed and asks, and wants the user", () => {
    expect(botRowState({ ...answered, hasPendingUserInput: true })).toBe("asking");
    expect(botRowState({ ...answered, latestRun: failedRun, botReport: report(3) })).toBe(
      "replied",
    );
    const section = resolveBotsSection([answered], closed);
    expect(section.rows.map((row) => row.thread)).toEqual([answered]);
    expect(section.needsYouCount).toBe(1);
  });
});
