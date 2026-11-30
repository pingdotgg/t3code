import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type BotThread,
  botNotice,
  resolveBotsSection,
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

const unread = bot("Unread", {
  lastVisitedAt: "2026-11-23T09:00:00.000Z",
  latestRun: { ...bot("x").latestRun!, status: "failed" },
});
const completed = bot("Completed");
const settled = bot("Settled", { settledOverride: "settled" });
const working = bot("Working", {
  runtime: {
    status: "running",
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: completedAt,
  },
});
const keyOf = (thread: BotThread) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
const titles = (section: ReturnType<typeof resolveBotsSection<BotThread>>) =>
  section.rows.map(({ thread, dimmed }) => `${thread.title}${dimmed ? " (dim)" : ""}`);
const all = [working, settled, unread, completed];
const closed = { expanded: true, showAll: false, routeThreadKey: null };

describe("botRowState", () => {
  it("needs the user when unread, even if the run failed", () => {
    expect(botRowState(unread)).toBe("needs-you");
  });

  it("needs the user when its latest run completed, read or not", () => {
    expect(botRowState(completed)).toBe("needs-you");
  });

  it("is quiet once settled, and working while it runs", () => {
    expect(botRowState(settled)).toBe("quiet");
    expect(botRowState(working)).toBe("working");
  });
});

describe("botNotice", () => {
  it("colors by the kind of notice, not by the bot", () => {
    const of = (thread: BotThread) => botNotice(botRowState(thread), thread);
    expect(of(completed)).toBe("done");
    expect(of(unread)).toBe("failed");
    expect(of(bot("Asking", { hasPendingUserInput: true }))).toBe("asking");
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
    expect(titles(section)).toEqual(["Completed", "Unread"]);
    expect(section.needsYouCount).toBe(2);
    expect(section.working).toBe(true);
  });

  it("reveals quiet and working bots dimmed under show all", () => {
    expect(titles(resolveBotsSection(all, { ...closed, showAll: true }))).toEqual([
      "Completed",
      "Settled (dim)",
      "Unread",
      "Working (dim)",
    ]);
  });

  it("lists every bot that needs the user for the collapsed dock, even with no rows shown", () => {
    const section = resolveBotsSection(all, { ...closed, expanded: false });
    expect(section.rows).toEqual([]);
    expect(section.needsYou.map((thread) => thread.title)).toEqual(["Completed", "Unread"]);
  });

  it("gives each row the state its one status slot shows", () => {
    const states = resolveBotsSection(all, { ...closed, showAll: true }).rows.map(
      ({ thread, state }) => [thread.title, state],
    );
    expect(states).toEqual([
      ["Completed", "needs-you"],
      ["Settled", "quiet"],
      ["Unread", "needs-you"],
      ["Working", "working"],
    ]);
  });

  it("keeps the routed bot visible while hidden or collapsed", () => {
    expect(titles(resolveBotsSection(all, { ...closed, routeThreadKey: keyOf(settled) }))).toEqual([
      "Completed",
      "Settled (dim)",
      "Unread",
    ]);
    expect(
      titles(
        resolveBotsSection(all, { ...closed, expanded: false, routeThreadKey: keyOf(working) }),
      ),
    ).toEqual(["Working (dim)"]);
  });

  it("collapses to its header when no bot needs the user", () => {
    const section = resolveBotsSection([settled, working], closed);
    expect(section.rows).toEqual([]);
    expect(section.needsYouCount).toBe(0);
  });
});

describe("bot groups", () => {
  const lead = bot("UW27 · 1");
  const bookings = bot("Bookings · 8", { lastVisitedAt: "2026-11-23T09:00:00.000Z" });
  const marketing = bot("Marketing", { settledOverride: "settled" });
  const organizer = bot("Expense Organizer · 3");
  const reconciler = bot("Expense Reconciliation", { settledOverride: "settled" });
  const grouping = (thread: BotThread) =>
    thread === lead
      ? { group: "UW27", lead: true }
      : thread === bookings || thread === marketing
        ? { group: "UW27" }
        : thread === organizer || thread === reconciler
          ? { group: "Finance" }
          : null;
  const threads = [lead, bookings, marketing, organizer, reconciler, completed];
  const shape = (section: ReturnType<typeof resolveBotsSection<BotThread>>) =>
    section.entries.map((entry) =>
      entry.kind === "group-header"
        ? `[${entry.group.name}]`
        : `${entry.row.inGroup ? "  " : ""}${entry.row.group ? `<${entry.row.group.name}> ` : ""}${entry.row.thread.title}`,
    );

  it("collapses each group to one row that sums its members' counts", () => {
    const section = resolveBotsSection(threads, { ...closed, grouping });
    expect(shape(section)).toEqual(["Completed", "[Finance]", "<UW27> UW27 · 1"]);
    const uw27 = section.rows.find((row) => row.group)!.group!;
    expect(uw27).toMatchObject({ count: 9, open: false, notices: ["done", "done"] });
    expect(section.needsYouCount).toBe(4);
  });

  it("indents an open group's members under its lead or header", () => {
    const section = resolveBotsSection(threads, {
      ...closed,
      showAll: true,
      grouping,
      expandedGroups: new Set(["UW27", "Finance"]),
    });
    expect(shape(section)).toEqual([
      "Completed",
      "[Finance]",
      "  Expense Organizer · 3",
      "  Expense Reconciliation",
      "<UW27> UW27 · 1",
      "  Bookings · 8",
      "  Marketing",
    ]);
  });

  it("lines an ungrouped bot up with a leadless group, so the group never reads as its child", () => {
    const doctor = bot("Bot Doctor · 9", { hasPendingUserInput: true });
    const asking = bot("Expense Organizer · 4", { hasPendingUserInput: true });
    const section = resolveBotsSection([doctor, asking, reconciler], {
      ...closed,
      grouping: (thread) => (thread === doctor ? null : { group: "Finance" }),
      expandedGroups: new Set(["Finance"]),
    });
    expect(shape(section)).toEqual(["Bot Doctor · 9", "[Finance]", "  Expense Organizer · 4"]);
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
        entry.kind === "row" ? entry.row.group?.label : entry.group.label,
      ),
    ).toEqual(["Finance", "Umbrella Weekend"]);
  });

  it("sorts a led group by the lead's name it shows, not by the group's", () => {
    const cfo = bot("CFO · 2");
    const dispatch = bot("Dispatch · 1");
    const section = resolveBotsSection([dispatch, cfo], {
      ...closed,
      grouping: (thread) => (thread === cfo ? { name: "CFO", group: "Finance", lead: true } : null),
    });
    expect(
      section.entries.map((entry) =>
        entry.kind === "row" ? (entry.row.group?.label ?? entry.row.thread.title) : "",
      ),
    ).toEqual(["CFO", "Dispatch · 1"]);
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
    expect(shape(folded)).toEqual(["Bookings · 8"]);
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
