import { groupBotNestedThreads } from "@t3tools/client-runtime/state/bots";
import {
  BotId,
  EnvironmentId,
  ThreadId,
  type BotManagedThreadLink,
  type BotSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botAvatarInitials,
  filterBotsList,
  filterSidebarThreadsExcludingBots,
  findHatchBot,
  isBotConflictError,
  isProtectedBotMemoryFile,
  isValidBotHandle,
  isValidBotRoutineTime,
  normalizePlaybookSlug,
  normalizeTopicFilePath,
  parseBotDetailRouteParams,
  parseBotEditorRouteParams,
  resolveBotDisplayStatus,
  scopedBotKey,
  selectedBotKey,
  suggestBotHandle,
} from "./botsModel";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

function makeBot(
  overrides: Omit<Partial<BotSummary>, "id"> & {
    readonly id: string;
    readonly handle: string;
    readonly name: string;
  },
): BotSummary {
  return {
    id: BotId.make(overrides.id),
    name: overrides.name,
    handle: overrides.handle,
    title: overrides.title,
    description: overrides.description,
    avatar: overrides.avatar ?? { kind: "icon", value: "robot", color: "#3B82F6" },
    preferredModelSelection: null,
    defaultRuntimeMode: null,
    assignedProjectIds: overrides.assignedProjectIds ?? [],
    skillNames: [],
    connectedAppIds: [],
    browserProfileId: null,
    mainThreadId: overrides.mainThreadId ?? null,
    createdAt: "2026-11-28T00:00:00.000Z",
    updatedAt: "2026-11-28T00:00:00.000Z",
    archivedAt: overrides.archivedAt ?? null,
    template: overrides.template,
    activity: overrides.activity ?? "idle",
    pendingApprovalsCount: overrides.pendingApprovalsCount ?? 0,
    pendingQuestionsCount: overrides.pendingQuestionsCount ?? 0,
    activeThreadsCount: overrides.activeThreadsCount ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    identityDrift: overrides.identityDrift ?? false,
  };
}

describe("mobile bots model", () => {
  const hatch = makeBot({
    id: "bot-hatch",
    handle: "hatch",
    name: "Hatch",
    title: "Bot architect",
    template: "hatch",
    mainThreadId: ThreadId.make("thread-hatch-main"),
  });
  const release = makeBot({
    id: "bot-release",
    handle: "release-shepherd",
    name: "Release Shepherd",
    title: "CI & releases",
    description: "Monitors pipelines and drafts release notes.",
    activity: "working",
    mainThreadId: ThreadId.make("thread-release-main"),
  });
  const archived = makeBot({
    id: "bot-old",
    handle: "legacy-bot",
    name: "Legacy Bot",
    archivedAt: "2026-11-20T00:00:00.000Z",
  });

  it("filters active vs archived bots and matches handle/name/description queries", () => {
    const bots = [hatch, release, archived];
    expect(filterBotsList(bots, { filter: "active", query: "" }).map((b) => b.id)).toEqual([
      hatch.id,
      release.id,
    ]);
    expect(filterBotsList(bots, { filter: "archived", query: "" }).map((b) => b.id)).toEqual([
      archived.id,
    ]);
    expect(filterBotsList(bots, { filter: "active", query: "@release" }).map((b) => b.id)).toEqual([
      release.id,
    ]);
    expect(filterBotsList(bots, { filter: "active", query: "pipelines" }).map((b) => b.id)).toEqual(
      [release.id],
    );
  });

  it("finds the active hatch bot and ignores archived hatch entries", () => {
    expect(findHatchBot([release, hatch])?.id).toBe(hatch.id);
    expect(
      findHatchBot([
        makeBot({
          id: "bot-hatch-archived",
          handle: "hatch",
          name: "Hatch",
          template: "hatch",
          archivedAt: "2026-11-21T00:00:00.000Z",
        }),
      ]),
    ).toBeNull();
  });

  it("validates handles, memory paths, playbook slugs, conflicts, and display statuses", () => {
    expect(suggestBotHandle("Release Shepherd!")).toBe("release-shepherd");
    expect(isValidBotHandle("release-shepherd")).toBe(true);
    expect(isValidBotHandle("Bad Handle!")).toBe(false);
    expect(isProtectedBotMemoryFile("IDENTITY.md")).toBe(true);
    expect(isProtectedBotMemoryFile("MEMORY.md")).toBe(true);
    expect(isProtectedBotMemoryFile("topics/ci.md")).toBe(false);
    expect(normalizeTopicFilePath("Deploy Checklist")).toBe("topics/deploy-checklist.md");
    expect(normalizePlaybookSlug("Weekly Triage!")).toBe("weekly-triage");
    expect(isBotConflictError({ code: "conflict", message: "stale" })).toBe(true);
    expect(isBotConflictError(new Error("network failed"))).toBe(false);
    expect(resolveBotDisplayStatus(release)).toBe("working");
    expect(resolveBotDisplayStatus(archived)).toBe("archived");
    expect(botAvatarInitials(release)).toBe("RS");
    expect(
      selectedBotKey({
        index: 1,
        routes: [
          { name: "Home" },
          { name: "BotDetail", params: { environmentId: "env-a", botId: "bot-release" } },
        ],
      }),
    ).toBe(scopedBotKey("env-a", "bot-release"));
  });

  it("hides bot-owned main and descendant threads from the project sidebar per environment", () => {
    const tUser = { environmentId: ENV_A, id: ThreadId.make("t-user"), parentThreadId: null };
    const tBotMain = {
      environmentId: ENV_A,
      id: ThreadId.make("t-bot-main"),
      parentThreadId: null,
    };
    const tBotChild = {
      environmentId: ENV_A,
      id: ThreadId.make("t-bot-child"),
      parentThreadId: ThreadId.make("t-bot-main"),
    };
    const tOtherEnvSameId = {
      environmentId: ENV_B,
      id: ThreadId.make("t-bot-main"),
      parentThreadId: null,
    };
    const all = [tUser, tBotMain, tBotChild, tOtherEnvSameId];
    const filtered = filterSidebarThreadsExcludingBots(
      all,
      new Map([[ENV_A, new Set([ThreadId.make("t-bot-main")])]]),
    );
    expect(filtered).toEqual([tUser, tOtherEnvSameId]);

    // Returns the original array reference when no bot threads are registered.
    expect(filterSidebarThreadsExcludingBots(all, new Map())).toBe(all);
  });

  it("groups nested child threads deterministically under a bot", () => {
    const childId = ThreadId.make("t-routine-1");
    const grandChildId = ThreadId.make("t-routine-1-sub");
    const links: ReadonlyArray<BotManagedThreadLink> = [
      {
        threadId: childId,
        botId: release.id,
        kind: "routine",
        parentThreadId: release.mainThreadId,
        createdAt: "2026-11-28T01:00:00.000Z",
      },
    ];
    const grouped = groupBotNestedThreads(release, links, [
      {
        id: release.mainThreadId!,
        parentThreadId: null,
        title: "Release Shepherd",
        updatedAt: "2026-11-28T02:00:00.000Z",
      },
      {
        id: childId,
        parentThreadId: release.mainThreadId,
        title: "Nightly CI Check",
        updatedAt: "2026-11-28T02:05:00.000Z",
      },
      {
        id: grandChildId,
        parentThreadId: childId,
        title: "Flaky test investigation",
        updatedAt: "2026-11-28T02:06:00.000Z",
      },
    ]);
    expect(grouped.flatNestedThreads.map((entry) => [entry.threadId, entry.depth])).toEqual([
      [childId, 1],
      [grandChildId, 2],
    ]);
  });

  it("safely parses deep-link route params without throwing on malformed input", () => {
    expect(parseBotDetailRouteParams(undefined)).toBeNull();
    expect(parseBotDetailRouteParams({ environmentId: "   ", botId: "bot-1" })).toBeNull();
    expect(parseBotDetailRouteParams({ environmentId: "env-a", botId: "" })).toBeNull();
    expect(parseBotDetailRouteParams({ environmentId: ["env-a"], botId: ["bot-1"] })).toEqual({
      environmentId: EnvironmentId.make("env-a"),
      botId: BotId.make("bot-1"),
    });

    expect(parseBotEditorRouteParams(undefined)).toBeNull();
    expect(parseBotEditorRouteParams({ environmentId: "env-a" })).toEqual({
      environmentId: EnvironmentId.make("env-a"),
      botId: null,
      hasInvalidBotId: false,
    });
    expect(parseBotEditorRouteParams({ environmentId: "env-a", botId: "   " })).toEqual({
      environmentId: EnvironmentId.make("env-a"),
      botId: null,
      hasInvalidBotId: true,
    });
    expect(parseBotEditorRouteParams({ environmentId: "env-a", botId: "bot-1" })).toEqual({
      environmentId: EnvironmentId.make("env-a"),
      botId: BotId.make("bot-1"),
      hasInvalidBotId: false,
    });
  });

  it("validates 24-hour HH:MM routine wall times strictly", () => {
    expect(isValidBotRoutineTime("00:00")).toBe(true);
    expect(isValidBotRoutineTime("09:30")).toBe(true);
    expect(isValidBotRoutineTime("23:59")).toBe(true);
    expect(isValidBotRoutineTime("24:00")).toBe(false);
    expect(isValidBotRoutineTime("99:99")).toBe(false);
    expect(isValidBotRoutineTime("9:00")).toBe(false);
  });
});
