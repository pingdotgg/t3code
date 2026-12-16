import type {
  BotIconId,
  EnvironmentId,
  ProjectId,
  ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  BOT_SYMBOL_BY_ICON,
  botNativeIosSfSymbol,
  botSymbolName,
  buildMobileBotSupervisionPatch,
  countMobileOpenCircuits,
  countMobileWatchdogAttention,
  filterMobileNonBotProjects,
  formatMobileCompactAge,
  formatMobileTokenUsage,
  isMobileBotSupervisionEligible,
  isMobileBotSupervisionThreadEligible,
  isMobileBotThread,
  isMobileThreadSupervisedByBot,
  mobileContextUsagePercent,
  mobileContractLinePreview,
  mobileWatchdogTone,
  mobileWechatHeader,
  parseMobileLaneContract,
  rankMobileInboxItems,
  rankMobileWatchdogTargets,
  withMobileBotTarget,
} from "./bot.logic";

const ENVIRONMENT_ID = "env-1" as EnvironmentId;

function serverConfigs(settings: {
  readonly botEnabled: boolean;
  readonly botThreadId: string | null;
}) {
  return new Map([[ENVIRONMENT_ID, { settings: settings as unknown as ServerSettings }]]);
}

function thread(id: string, projectId: string, archivedAt: string | null = null) {
  return {
    environmentId: ENVIRONMENT_ID,
    id: id as ThreadId,
    projectId: projectId as ProjectId,
    archivedAt,
  };
}

function project(id: string, workspaceRoot: string) {
  return {
    environmentId: ENVIRONMENT_ID,
    id: id as ProjectId,
    title: id,
    workspaceRoot,
  };
}

describe("mobileWechatHeader", () => {
  const state = (
    overrides: Partial<NonNullable<Parameters<typeof mobileWechatHeader>[0]["state"]>> = {},
  ) => ({
    botId: "wechat-bot",
    enabled: true,
    activated: true,
    status: "connected" as const,
    ...overrides,
  });

  it("hides WeChat when the setting or the permission is off", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: false,
        canMutateWechat: true,
        boundToBot: true,
        state: state(),
      }),
    ).toEqual({ kind: "hidden" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: false,
        boundToBot: true,
        state: state(),
      }),
    ).toEqual({ kind: "hidden" });
  });

  it("offers pairing until WeChat has a bot id", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: null,
      }),
    ).toEqual({ kind: "connect" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: state({ botId: null }),
      }),
    ).toEqual({ kind: "connect" });
  });

  it("reports paused before the binding state", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: state({ enabled: false }),
      }),
    ).toEqual({ kind: "status", status: "paused" });
  });

  it("reports a connected WeChat that is not bound to this bot", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: false,
        state: state(),
      }),
    ).toEqual({ kind: "status", status: "not-bound" });
  });

  it("reports connected, awaiting activation and offline states", () => {
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: true,
        state: state(),
      }),
    ).toEqual({ kind: "status", status: "connected" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: true,
        state: state({ activated: false, status: "scanned" }),
      }),
    ).toEqual({ kind: "status", status: "awaiting-activation" });
    expect(
      mobileWechatHeader({
        wechatEnabled: true,
        canMutateWechat: true,
        boundToBot: true,
        state: state({ status: "offline" }),
      }),
    ).toEqual({ kind: "status", status: "offline" });
  });
});

describe("isMobileBotThread", () => {
  it("hides the configured bot thread even when the bot switch is off", () => {
    expect(
      isMobileBotThread(
        thread("thread-1", "project-1"),
        serverConfigs({
          botEnabled: false,
          botThreadId: "thread-1" as ThreadId,
        }),
      ),
    ).toBe(true);
  });

  it("hides internal bot: threads without any server config", () => {
    expect(isMobileBotThread(thread("bot:123", "project-1"), new Map())).toBe(true);
  });

  it("keeps ordinary threads and archived bot threads visible", () => {
    expect(
      isMobileBotThread(
        thread("thread-2", "project-1"),
        serverConfigs({
          botEnabled: true,
          botThreadId: "thread-1" as ThreadId,
        }),
      ),
    ).toBe(false);
    expect(isMobileBotThread(thread("bot:123", "project-1", "2026-01-01"), new Map())).toBe(false);
  });
});

describe("filterMobileNonBotProjects", () => {
  const projects = [
    project("normal", "/work/normal"),
    project("bot-project", "/work/bot-project"),
    project("orphan-bot-project", "/work/bot"),
  ];
  const threads = [thread("thread-1", "normal"), thread("bot:123", "bot-project")];

  it("drops the bot project and its orphaned bot workspace while the bot is enabled", () => {
    expect(
      filterMobileNonBotProjects(
        projects,
        threads,
        serverConfigs({ botEnabled: true, botThreadId: "bot:123" as ThreadId }),
      ).map((entry) => entry.id),
    ).toEqual(["normal"]);
  });

  it("still drops them after the bot switch is turned off", () => {
    expect(
      filterMobileNonBotProjects(
        projects,
        threads,
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ).map((entry) => entry.id),
    ).toEqual(["normal"]);
  });

  it("keeps a bot-named workspace that has an ordinary active thread", () => {
    expect(
      filterMobileNonBotProjects(
        [project("real-bot", "/work/bot")],
        [thread("thread-1", "real-bot")],
        serverConfigs({ botEnabled: false, botThreadId: null }),
      ).map((entry) => entry.id),
    ).toEqual(["real-bot"]);
  });
});

const BASE_THREAD_ID = "thread-1" as ThreadId;
const BASE_LINEAGE = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: BASE_THREAD_ID,
} as const;

function supervisionThread(overrides: Record<string, unknown> = {}) {
  return {
    id: BASE_THREAD_ID,
    archivedAt: null,
    lineage: BASE_LINEAGE,
    handoff: null,
    settledOverride: null,
    settledAt: null,
    ...overrides,
  } as unknown as Parameters<typeof isMobileBotSupervisionEligible>[0];
}

function botSettings(
  overrides: Partial<{
    botEnabled: boolean;
    botThreadId: ThreadId | null;
    botGlobalSupervision: boolean;
    botExcludedThreadIds: ThreadId[];
    botWatchedThreadIds: ThreadId[];
  }> = {},
): Parameters<typeof isMobileBotSupervisionEligible>[1] &
  Parameters<typeof isMobileThreadSupervisedByBot>[1] {
  return {
    botEnabled: true,
    botThreadId: null,
    botGlobalSupervision: false,
    botExcludedThreadIds: [],
    botWatchedThreadIds: [],
    ...overrides,
  } as unknown as Parameters<typeof isMobileBotSupervisionEligible>[1] &
    Parameters<typeof isMobileThreadSupervisedByBot>[1];
}

const OTHER_THREAD_ID = "thread-2" as ThreadId;

describe("isMobileBotSupervisionThreadEligible", () => {
  it("accepts an ordinary active thread", () => {
    expect(isMobileBotSupervisionThreadEligible(supervisionThread())).toBe(true);
  });

  it("rejects legacy bot, archived and unlisted lineages", () => {
    expect(
      isMobileBotSupervisionThreadEligible(supervisionThread({ id: "bot:123" as ThreadId })),
    ).toBe(false);
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({ archivedAt: "2026-01-01T00:00:00.000Z" }),
      ),
    ).toBe(false);
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({
          lineage: { ...BASE_LINEAGE, relationshipToParent: "subagent" },
        }),
      ),
    ).toBe(false);
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({ lineage: { ...BASE_LINEAGE, sideChat: true } }),
      ),
    ).toBe(false);
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({ lineage: { ...BASE_LINEAGE, workflowStep: true } }),
      ),
    ).toBe(false);
    // A fork stays in the list and remains eligible.
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({ lineage: { ...BASE_LINEAGE, relationshipToParent: "fork" } }),
      ),
    ).toBe(true);
  });

  it("rejects threads that are moving away or that have ended", () => {
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({
          handoff: {
            state: "departing",
            handoffId: "handoff-1",
            environmentId: ENVIRONMENT_ID,
            label: "Remote",
          },
        }),
      ),
    ).toBe(false);
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({
          handoff: {
            state: "departed",
            handoffId: "handoff-1",
            environmentId: ENVIRONMENT_ID,
            label: "Remote",
            threadId: OTHER_THREAD_ID,
          },
        }),
      ),
    ).toBe(false);
    // A pending handoff has not left yet, so supervision is still meaningful.
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({
          handoff: {
            state: "pending",
            handoffId: "handoff-1",
            environmentId: ENVIRONMENT_ID,
            label: "Remote",
          },
        }),
      ),
    ).toBe(true);
    expect(
      isMobileBotSupervisionThreadEligible(supervisionThread({ settledOverride: "settled" })),
    ).toBe(false);
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({ settledAt: "2026-01-01T00:00:00.000Z" }),
      ),
    ).toBe(false);
    // Re-activating a settled thread keeps it eligible.
    expect(
      isMobileBotSupervisionThreadEligible(
        supervisionThread({
          settledOverride: "active",
          settledAt: "2026-01-01T00:00:00.000Z",
        }),
      ),
    ).toBe(true);
  });
});

describe("isMobileBotSupervisionEligible", () => {
  it("requires the Bot switch and excludes its own thread", () => {
    expect(isMobileBotSupervisionEligible(supervisionThread(), botSettings())).toBe(true);
    expect(
      isMobileBotSupervisionEligible(supervisionThread(), botSettings({ botEnabled: false })),
    ).toBe(false);
    expect(
      isMobileBotSupervisionEligible(
        supervisionThread(),
        botSettings({ botThreadId: BASE_THREAD_ID }),
      ),
    ).toBe(false);
    expect(isMobileBotSupervisionEligible(supervisionThread(), botSettings())).toBe(true);
  });
});

describe("isMobileThreadSupervisedByBot", () => {
  it("covers global, manual and excluded modes", () => {
    expect(
      isMobileThreadSupervisedByBot(BASE_THREAD_ID, botSettings({ botGlobalSupervision: true })),
    ).toBe(true);
    expect(
      isMobileThreadSupervisedByBot(
        BASE_THREAD_ID,
        botSettings({ botWatchedThreadIds: [BASE_THREAD_ID] }),
      ),
    ).toBe(true);
    expect(isMobileThreadSupervisedByBot(BASE_THREAD_ID, botSettings())).toBe(false);
    expect(
      isMobileThreadSupervisedByBot(
        BASE_THREAD_ID,
        botSettings({
          botGlobalSupervision: true,
          botExcludedThreadIds: [BASE_THREAD_ID],
        }),
      ),
    ).toBe(false);
  });
});

describe("buildMobileBotSupervisionPatch", () => {
  it("pauses under global supervision by excluding the thread without touching the watch list", () => {
    expect(
      buildMobileBotSupervisionPatch(
        botSettings({
          botGlobalSupervision: true,
          botWatchedThreadIds: [BASE_THREAD_ID],
        }),
        BASE_THREAD_ID,
        "pause",
      ),
    ).toEqual({
      botExcludedThreadIds: [BASE_THREAD_ID],
      botWatchedThreadIds: [],
    });
  });

  it("pauses under manual supervision by excluding the thread and dropping the watch entry", () => {
    expect(
      buildMobileBotSupervisionPatch(
        botSettings({ botWatchedThreadIds: [BASE_THREAD_ID, OTHER_THREAD_ID] }),
        BASE_THREAD_ID,
        "pause",
      ),
    ).toEqual({
      botExcludedThreadIds: [BASE_THREAD_ID],
      botWatchedThreadIds: [OTHER_THREAD_ID],
    });
  });

  it("resumes by clearing the exclusion and watching the thread once", () => {
    expect(
      buildMobileBotSupervisionPatch(
        botSettings({
          botExcludedThreadIds: [BASE_THREAD_ID],
          botWatchedThreadIds: [BASE_THREAD_ID],
        }),
        BASE_THREAD_ID,
        "resume",
      ),
    ).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [BASE_THREAD_ID],
    });
    expect(buildMobileBotSupervisionPatch(botSettings(), BASE_THREAD_ID, "resume")).toEqual({
      botExcludedThreadIds: [],
      botWatchedThreadIds: [BASE_THREAD_ID],
    });
  });
});

describe("Bot icon mapping", () => {
  it("maps every BotIconId on Android and falls back to cpu on iOS", () => {
    const icons = Object.keys(BOT_SYMBOL_BY_ICON) as BotIconId[];
    expect(icons).toHaveLength(9);
    for (const icon of icons) {
      expect(botSymbolName(icon)).toBe(BOT_SYMBOL_BY_ICON[icon]);
    }
    expect(BOT_SYMBOL_BY_ICON.bot).toBe("robot");
    expect(botSymbolName("bot")).toBe("robot");
    expect(botSymbolName(undefined)).toBe(BOT_SYMBOL_BY_ICON.paw);
    // The custom "robot" glyph has no SF Symbol, so iOS uses the system cpu icon.
    expect(botNativeIosSfSymbol("bot")).toBe("cpu");
    expect(botNativeIosSfSymbol("cat")).toBe("cat");
  });
});

describe("Supervision summary helpers", () => {
  it("formats Router context usage and clamps the bar", () => {
    expect(formatMobileTokenUsage(18_400, 200_000)).toBe("18.4k / 200k");
    expect(formatMobileTokenUsage(null, 200_000)).toBe("0 / 200k");
    expect(formatMobileTokenUsage(null, null)).toBe("—");
    expect(mobileContextUsagePercent(500, 200)).toBe(100);
    expect(mobileContextUsagePercent(-1, 200)).toBe(0);
    expect(mobileContextUsagePercent(50, 0)).toBe(0);
  });

  it("formats compact relative ages for cards and health checks", () => {
    const now = Date.parse("2026-01-01T12:00:00.000Z");
    expect(formatMobileCompactAge("2026-01-01T11:59:15.000Z", now)).toBe("45s");
    expect(formatMobileCompactAge("2026-01-01T11:49:00.000Z", now)).toBe("11m");
    expect(formatMobileCompactAge("2026-01-01T09:00:00.000Z", now)).toBe("3h");
    expect(formatMobileCompactAge("2025-12-29T12:00:00.000Z", now)).toBe("3d");
    expect(formatMobileCompactAge(null, now)).toBe("");
  });

  it("reads a lane contract summary", () => {
    const summary = parseMobileLaneContract(
      [
        "# Bot Lane: Ship it",
        "",
        "- Branch: feat/ship",
        "",
        "## Goal",
        "",
        "Ship the build.",
        "",
        "## User Constraints",
        "",
        "- No force pushes.",
        "",
        "## Watchdog State",
        "",
        "- Health: healthy",
      ].join("\n"),
    );
    expect(summary).toEqual({
      title: "Ship it",
      branch: "feat/ship",
      goal: "Ship the build.",
      userConstraints: "- No force pushes.",
      watchdogState: "- Health: healthy",
    });
    expect(parseMobileLaneContract(null).goal).toBeNull();
  });

  it("previews the first meaningful contract line without a list marker", () => {
    expect(mobileContractLinePreview("\n- Initial prompt: ship it\nmore")).toBe(
      "Initial prompt: ship it",
    );
    expect(mobileContractLinePreview("* Health: healthy")).toBe("Health: healthy");
    expect(mobileContractLinePreview("  ")).toBeNull();
    expect(mobileContractLinePreview(null)).toBeNull();
  });

  it("orders watchdog targets and counts attention", () => {
    const targets = [
      {
        title: "Calm",
        targetKind: "supervised_thread",
        healthStatus: "healthy",
        circuitState: "closed",
      },
      { title: "Bot", targetKind: "bot_router", healthStatus: "healthy", circuitState: "closed" },
      {
        title: "Stuck",
        targetKind: "supervised_thread",
        healthStatus: "circuit_open",
        circuitState: "open",
      },
    ] as never;
    expect(rankMobileWatchdogTargets(targets).map((target) => target.title)).toEqual([
      "Bot",
      "Stuck",
      "Calm",
    ]);
    expect(countMobileWatchdogAttention(targets)).toBe(1);
    expect(countMobileOpenCircuits(targets)).toBe(1);
    const all = withMobileBotTarget(
      {
        title: "Bot",
        targetKind: "bot_router",
        healthStatus: "stalled",
        circuitState: "closed",
      } as never,
      targets,
    );
    expect(countMobileWatchdogAttention(all)).toBe(2);
    expect(countMobileOpenCircuits(all)).toBe(1);
    expect(mobileWatchdogTone("stalled")).toBe("danger");
    expect(mobileWatchdogTone("degraded")).toBe("attention");
    expect(mobileWatchdogTone("healthy")).toBe("healthy");
  });

  it("ranks inbox items and drops resolved ones", () => {
    const items = [
      { id: "m", kind: "mention", resolvedAt: null, createdAt: "2026-01-01T00:00:00Z" },
      {
        id: "c",
        kind: "watchdog_circuit_open",
        resolvedAt: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "r",
        kind: "approval",
        resolvedAt: "2026-01-02T00:00:00Z",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ] as never;
    expect(rankMobileInboxItems(items).map((item) => item.id)).toEqual(["c", "m"]);
  });
});
