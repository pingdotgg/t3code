import {
  collectBotOwnedThreadIds,
  filterOutBotOwnedSidebarThreads,
  groupBotNestedThreads,
} from "@t3tools/client-runtime/state/bots";
import {
  BOT_MENTION_KIND,
  BotId,
  ProjectId,
  ThreadId,
  type BotManagedThreadLink,
  type BotSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parsePersistedState } from "../../uiStateStore";
import { matchComposerBotItems } from "../chat/composerBotMentions";
import {
  botThreadOriginLabel,
  buildBotAvatar,
  detectMemoryWriteConflict,
  formatRoutineScheduleSummary,
  HATCH_BOT_DEFAULTS,
  isValidRoutineTimeOfDay,
  parseBotWorkspaceTab,
  parseOptionalNonEmptyId,
  resolveHatchBot,
  resolveSafeAvatarColor,
  sanitizeBotHandleInput,
  sanitizeBotSlugInput,
  totalBotAttentionCount,
} from "./botUiHelpers";

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: BotId.make("bot-1"),
    name: "Release Captain",
    handle: "release-captain",
    description: "Coordinates releases and PR checks",
    avatar: { kind: "emoji", value: "🚢", color: "#3b82f6" },
    preferredModelSelection: null,
    defaultRuntimeMode: null,
    assignedProjectIds: [ProjectId.make("proj-1")],
    skillNames: [],
    connectedAppIds: [],
    browserProfileId: null,
    mainThreadId: ThreadId.make("thread-bot-main"),
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    archivedAt: null,
    activity: "idle",
    pendingApprovalsCount: 0,
    pendingQuestionsCount: 0,
    activeThreadsCount: 0,
    unreadCount: 0,
    identityDrift: false,
    ...overrides,
  };
}

describe("Web Bots UI helpers and integration logic", () => {
  it("filters bot-owned main and descendant threads out of Projects Mode sidebar", () => {
    const bot = makeBot({ mainThreadId: ThreadId.make("thread-bot-main") });
    const ownedIds = collectBotOwnedThreadIds([bot]);
    const threads = [
      { id: ThreadId.make("thread-normal"), parentThreadId: null },
      { id: ThreadId.make("thread-bot-main"), parentThreadId: null },
      { id: ThreadId.make("thread-bot-child"), parentThreadId: ThreadId.make("thread-bot-main") },
      {
        id: ThreadId.make("thread-bot-grandchild"),
        parentThreadId: ThreadId.make("thread-bot-child"),
      },
    ];

    const filtered = filterOutBotOwnedSidebarThreads(threads, ownedIds);
    expect(filtered.map((thread) => thread.id)).toEqual([ThreadId.make("thread-normal")]);
  });

  it("hides routine/handoff-started threads of active bots and returns archived bots' threads to Projects Mode", () => {
    const active = makeBot({ id: BotId.make("bot-active"), mainThreadId: ThreadId.make("t-a") });
    const archived = makeBot({
      id: BotId.make("bot-archived"),
      mainThreadId: ThreadId.make("t-b"),
      archivedAt: "2026-11-02T00:00:00.000Z",
    });
    const link = (botId: string, threadId: string, kind: BotManagedThreadLink["kind"]) => ({
      botId: BotId.make(botId),
      threadId: ThreadId.make(threadId),
      kind,
      parentThreadId: null,
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    const ownedIds = collectBotOwnedThreadIds(
      [active, archived],
      [
        link("bot-active", "t-routine", "routine"),
        link("bot-active", "t-handoff", "handoff"),
        link("bot-archived", "t-archived-routine", "routine"),
      ],
    );
    const threads = ["t-user", "t-a", "t-routine", "t-handoff", "t-b", "t-archived-routine"].map(
      (id) => ({ id: ThreadId.make(id), parentThreadId: null }),
    );

    expect(filterOutBotOwnedSidebarThreads(threads, ownedIds).map((thread) => thread.id)).toEqual([
      "t-user",
      "t-b",
      "t-archived-routine",
    ]);
  });

  it("groups nested bot threads deterministically across main, routine, and handoff origins", () => {
    const bot = makeBot({ mainThreadId: ThreadId.make("thread-main") });
    const links: ReadonlyArray<BotManagedThreadLink> = [
      {
        threadId: ThreadId.make("thread-routine"),
        botId: bot.id,
        kind: "routine",
        parentThreadId: ThreadId.make("thread-main"),
        createdAt: "2026-11-02T09:00:00.000Z",
      },
      {
        threadId: ThreadId.make("thread-handoff"),
        botId: bot.id,
        kind: "handoff",
        parentThreadId: ThreadId.make("thread-routine"),
        createdAt: "2026-11-02T09:05:00.000Z",
      },
    ];
    const shells = [
      {
        id: ThreadId.make("thread-main"),
        parentThreadId: null,
        updatedAt: "2026-11-02T08:00:00.000Z",
      },
      {
        id: ThreadId.make("thread-routine"),
        parentThreadId: ThreadId.make("thread-main"),
        updatedAt: "2026-11-02T09:00:00.000Z",
      },
      {
        id: ThreadId.make("thread-handoff"),
        parentThreadId: ThreadId.make("thread-routine"),
        updatedAt: "2026-11-02T09:05:00.000Z",
      },
    ];

    const grouped = groupBotNestedThreads(bot, links, shells);
    expect(grouped.totalThreadCount).toBe(3);
    expect(grouped.nestedThreads).toHaveLength(1);
    expect(grouped.nestedThreads[0]?.threadId).toBe(ThreadId.make("thread-routine"));
    expect(grouped.nestedThreads[0]?.children[0]?.threadId).toBe(ThreadId.make("thread-handoff"));
    expect(grouped.nestedThreads[0]?.children[0]?.depth).toBe(2);
  });

  it("resolves active Hatch bot ahead of archived or fallback handle matches", () => {
    const archivedHatch = makeBot({
      id: BotId.make("bot-old-hatch"),
      handle: "hatch",
      template: "hatch",
      archivedAt: "2026-11-01T10:00:00.000Z",
    });
    const activeHatch = makeBot({
      id: BotId.make("bot-active-hatch"),
      handle: "hatch-v2",
      template: "hatch",
      archivedAt: null,
    });

    expect(resolveHatchBot([archivedHatch, activeHatch])?.id).toBe(BotId.make("bot-active-hatch"));
    expect(resolveHatchBot([archivedHatch])?.id).toBe(BotId.make("bot-old-hatch"));
    expect(resolveHatchBot([makeBot()])).toBeNull();
    expect(HATCH_BOT_DEFAULTS.template).toBe("hatch");
  });

  it("detects SHA-256 optimistic concurrency conflicts for Memory editor", () => {
    expect(
      detectMemoryWriteConflict({ code: "conflict", message: "File modified on disk" }).isConflict,
    ).toBe(true);
    expect(
      detectMemoryWriteConflict(new Error("expectedSha256 mismatch on IDENTITY.md")).isConflict,
    ).toBe(true);
    expect(detectMemoryWriteConflict(new Error("Permission denied")).isConflict).toBe(false);
  });

  it("ranks @bot composer mentions, uses BOT_MENTION_KIND, and excludes archived bots", () => {
    const bots: ReadonlyArray<BotSummary> = [
      makeBot({
        id: BotId.make("bot-archived"),
        name: "Release Archived",
        handle: "release-old",
        archivedAt: "2026-11-01T12:00:00.000Z",
      }),
      makeBot({
        id: BotId.make("bot-qa"),
        name: "QA Auditor",
        handle: "qa-bot",
        description: "Audits test suites and flaky runs",
      }),
      makeBot({
        id: BotId.make("bot-release"),
        name: "Release Captain",
        handle: "release",
      }),
    ];

    const items = matchComposerBotItems({ bots, query: "rel" });
    expect(items).toHaveLength(1);
    expect(items[0]?.mentionKind).toBe(BOT_MENTION_KIND);
    expect(items[0]?.label).toBe("@release");
    expect(items[0]?.botId).toBe(BotId.make("bot-release"));
  });

  it("persists sidebarMode with projects default and valid bots round-trip", () => {
    expect(parsePersistedState({}).sidebarMode).toBe("projects");
    expect(parsePersistedState({ sidebarMode: "bots" }).sidebarMode).toBe("bots");
    expect(
      parsePersistedState({ sidebarMode: "unknown" as unknown as "projects" }).sidebarMode,
    ).toBe("projects");
  });

  it("sanitizes handles/slugs, formats routine schedules, and computes attention totals", () => {
    expect(sanitizeBotHandleInput(" @Release Captain! ")).toBe("release-captain-");
    expect(sanitizeBotSlugInput("Deploy Checklist / Prod")).toBe("deploy-checklist-prod");
    expect(parseBotWorkspaceTab("memory")).toBe("memory");
    expect(parseBotWorkspaceTab("invalid")).toBe("threads");
    expect(formatRoutineScheduleSummary({ type: "interval", everyMs: 3_600_000 })).toBe(
      "Every hour",
    );
    expect(formatRoutineScheduleSummary({ type: "fixed_time", timeOfDay: "09:30" })).toBe(
      "At 09:30 daily",
    );
    expect(
      formatRoutineScheduleSummary({
        type: "fixed_time",
        timeOfDay: "09:30",
        weekdays: [1, 3, 5],
      }),
    ).toBe("At 09:30 (Mon, Wed, Fri)");
    const ptWeekdays = [1, 3, 5]
      .map((day) =>
        new Intl.DateTimeFormat("pt-BR", { weekday: "short", timeZone: "UTC" }).format(
          new Date(Date.UTC(2024, 0, 7 + day)),
        ),
      )
      .join(", ");
    expect(
      formatRoutineScheduleSummary(
        {
          type: "fixed_time",
          timeOfDay: "09:30",
          weekdays: [1, 3, 5],
        },
        undefined,
        "pt-BR",
      ),
    ).toBe(`At 09:30 (${ptWeekdays})`);
    expect(botThreadOriginLabel("routine")).toBe("Routine");
    expect(botThreadOriginLabel("descendant")).toBe("Nested");
    expect(
      formatRoutineScheduleSummary({
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      }),
    ).toBe("Webhook (x-hub-signature-256)");
    expect(
      buildBotAvatar({ emoji: "", name: "Release Captain", handle: "rc", color: "#10b981" }),
    ).toEqual({ kind: "monogram", value: "RC", color: "#10b981" });
    expect(
      totalBotAttentionCount(
        makeBot({ pendingApprovalsCount: 2, pendingQuestionsCount: 1, unreadCount: 3 }),
      ),
    ).toBe(3);
    expect(
      totalBotAttentionCount(
        makeBot({ pendingApprovalsCount: 1, pendingQuestionsCount: 0, unreadCount: 5 }),
      ),
    ).toBe(5);
  });

  it("validates route IDs, HH:MM times, and hex avatar colors safely (W-03/W-04/W-05)", () => {
    expect(parseOptionalNonEmptyId(undefined, BotId.make)).toBeNull();
    expect(parseOptionalNonEmptyId("", BotId.make)).toBeNull();
    expect(parseOptionalNonEmptyId("   \t ", BotId.make)).toBeNull();
    expect(parseOptionalNonEmptyId(" bot-42 ", BotId.make)).toBe(BotId.make("bot-42"));

    expect(isValidRoutineTimeOfDay("00:00")).toBe(true);
    expect(isValidRoutineTimeOfDay("09:30")).toBe(true);
    expect(isValidRoutineTimeOfDay("23:59")).toBe(true);
    expect(isValidRoutineTimeOfDay("9:30")).toBe(false);
    expect(isValidRoutineTimeOfDay("24:00")).toBe(false);
    expect(isValidRoutineTimeOfDay("99:99")).toBe(false);

    expect(resolveSafeAvatarColor("#10b981")).toBe("#10b981");
    expect(resolveSafeAvatarColor("red; background:url(x)")).toBe("#3b82f6");
    expect(resolveSafeAvatarColor("#fff")).toBe("#3b82f6");
  });
});
