import {
  type Bot,
  BotId,
  EnvironmentId,
  ProjectId,
  DEFAULT_UNIFIED_SETTINGS,
  type ServerProvider,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  applyBotToDraft,
  applyQuickAddToDraft,
  scheduledTaskDefaultModel,
  defaultScheduledTaskProjectId,
  matchesScheduledTaskScope,
  scheduleFromDraft,
  scheduleLabel,
  taskToDraft,
  unbindDraftFromThread,
} from "./scheduledTasksSettings.logic";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "SimplyCode",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const sameIdElsewhere = member("first", serverId);
const groups = [group("t3code", [first, second, third]), group("other", [other, sameIdElsewhere])];
const tasks = [first, second, third, other, sameIdElsewhere].map((project, index) => ({
  id: `task-${index}`,
  environmentId: project.environmentId,
  projectId: project.id,
}));

describe("scheduled task settings scope", () => {
  it.each<{ search: SettingsScopeSearch; expected: string[] }>([
    { search: {}, expected: ["task-0", "task-1", "task-2", "task-3", "task-4"] },
    { search: { machine: laptopId }, expected: ["task-0", "task-1"] },
    { search: { project: "t3code" }, expected: ["task-0", "task-1", "task-2"] },
    { search: { project: "t3code", machine: serverId }, expected: ["task-2"] },
    { search: { project: "t3code", checkout: second.physicalProjectKey }, expected: ["task-1"] },
    { search: { project: "missing" }, expected: [] },
    { search: { machine: "removed" }, expected: [] },
    { search: { project: "t3code", checkout: "removed" }, expected: [] },
    { search: { project: "other", machine: laptopId }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
  });

  it("defaults a new task to a pinned open project, and to an archived one only when scoped to it", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const project = (id: string, pinnedAt: string | null, archivedAt: string | null) => ({
      id: ProjectId.make(id),
      pinnedAt,
      archivedAt,
    });
    const all = resolveSettingsScope({}, groups, environments);
    const scoped = resolveSettingsScope({ project: "t3code" }, groups, environments);
    expect(
      defaultScheduledTaskProjectId([project("a", null, null), project("b", at, null)], all),
    ).toBe("b");
    expect(defaultScheduledTaskProjectId([project("x", null, at)], all)).toBe("");
    expect(defaultScheduledTaskProjectId([project("x", null, at)], scoped)).toBe("x");
  });

  it("keeps tasks with removed projects manageable at environment scope", () => {
    const removedProject = ProjectId.make("removed");
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({}, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(true);
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({ project: "t3code" }, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(false);
  });
});

const legacyTask: ScheduledTask = {
  id: ScheduledTaskId.make("legacy-task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "worktree", baseRef: "release" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

describe("editing scheduled task branch settings", () => {
  it("keeps an omitted origin flag on the local base branch", () => {
    const draft = taskToDraft(legacyTask);
    expect(draft.baseRef).toBe("release");
    expect(draft.startFromOrigin).toBe(false);
  });

  it("leaves the base automatic when a task without a worktree switches to one", () => {
    const draft = taskToDraft({ ...legacyTask, workspaceStrategy: { type: "root" } });
    expect(draft.baseRef).toBe("");
  });
});

describe("fixed-time scheduled tasks", () => {
  it("pads a stored single-digit hour so the time input shows it", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "9:05" },
    });
    expect(draft.timeOfDay).toBe("09:05");
  });

  it("keeps a fixed run time and rejects a cleared one", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "14:30" },
    });
    expect(scheduleFromDraft(draft)).toEqual({ type: "fixed_time", timeOfDay: "14:30" });
    // A native time input reports "" when it is cleared or only partly filled.
    expect(scheduleFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
  });
});

describe("scheduled task destination", () => {
  it("unbinding leaves the shared checkout for a new worktree from the remote", () => {
    const rootBound = taskToDraft({
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      workspaceStrategy: { type: "root" },
    });
    expect(unbindDraftFromThread(rootBound)).toMatchObject({
      threadId: "",
      workspaceMode: "worktree",
      startFromOrigin: true,
    });
  });
});

describe("one-time scheduled tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("round-trips the run time through the local date-time input", () => {
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...legacyTask, schedule: { type: "once", runAt } });
    expect(draft.scheduleMode).toBe("once");
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt });
    const moved = scheduleFromDraft({ ...draft, runAt: "2026-11-04T09:30" });
    expect(moved).toEqual({ type: "once", runAt: new Date("2026-11-04T09:30").toISOString() });
    expect(scheduleFromDraft({ ...draft, runAt: "" })).toBeNull();
  });

  it("rejects a time skipped by daylight saving", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2027-03-14T18:00:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2027-03-14T02:30" })).toBeNull();
  });

  it("keeps the saved offset when an edit stays in an hour that repeats", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    // 01:30 PST, the second 01:30 on 2026-11-01.
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2026-11-01T09:30:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2026-11-01T01:35" })).toEqual({
      type: "once",
      runAt: "2026-11-01T09:35:00.000Z",
    });
  });
});

describe("webhook scheduled tasks", () => {
  const signature = { header: "x-signature", encoding: "base64", prefix: "" } as const;
  const webhookTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "webhook", signature },
    webhook: { path: "/api/hooks/legacy-task/token", url: null, hasSecret: true },
  };

  it("round-trips dedupe settings, clears them, and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 10,
    };
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, dedupe },
    });
    expect(scheduleFromDraft(draft)).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: " \n ",
        coalesceKey: " \t ",
        coalesceWindowSeconds: "",
      }),
    ).toMatchObject({ dedupe: {} });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: `  ${dedupe.replayKey}  `,
        coalesceKey: `\t${dedupe.coalesceKey}\n`,
      }),
    ).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toMatchObject({ dedupe: {} });
    expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds: "" })).toMatchObject({
      dedupe: { replayKey: dedupe.replayKey, coalesceKey: dedupe.coalesceKey },
    });
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

  it("keeps a stored secret when the secret field is left blank", () => {
    const draft = taskToDraft(webhookTask);
    expect(draft.scheduleMode).toBe("webhook");
    expect(draft.signatureSecret).toBe("");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
      dedupe: {},
    });
  });

  it("round-trips the max age, treats blank as no limit, and rejects an invalid limit", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 90 },
    });
    expect(draft.maxDeliveryAgeMinutes).toBe("90");
    expect(scheduleFromDraft(draft)).toMatchObject({ maxDeliveryAgeMinutes: 90 });
    for (const blank of ["", "  "]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: blank })).toMatchObject({
        maxDeliveryAgeMinutes: null,
        dedupe: {},
      });
    }
    for (const invalid of ["0", "-5", "1.5", "abc", "1441"]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: invalid })).toBeNull();
    }
  });

  it("sends filters only when the form changed them", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.action", op: "in", value: ["opened", "reopened"] },
    ] as const;
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, filters },
    });
    expect(draft.filters.map((filter) => filter.op)).toEqual(["equals", "in"]);
    // A title-only save leaves the key out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(0, 1) })).toMatchObject({
      filters: filters.slice(0, 1),
    });
    // Removing every row is a change, so it clears the stored filters.
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [{ id: "f1", path: "body.action", op: "in", value: " , " }],
      }),
    ).toBeNull();
  });
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  type ModelConfig = { settings: UnifiedSettings; providers: readonly ServerProvider[] };
  const config: ModelConfig = {
    settings: { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-11-03T00:00:00.000Z",
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          {
            slug: "project-model",
            name: "Project",
            aliases: ["project-alias"],
            isCustom: false,
            capabilities: null,
          },
        ],
        skills: [],
        slashCommands: [],
      },
    ],
  };
  const resolve = (
    value: ModelConfig,
    project: { id: typeof projectId; defaultModelSelection?: typeof projectSelection } | null,
  ) =>
    scheduledTaskDefaultModel(
      value.settings,
      project,
      deriveProviderInstanceEntries(value.providers),
    );
  it("uses the advertised default instead of catalog order when no default is configured", () => {
    expect(
      resolve({ ...config, settings: { ...config.settings, defaultModelSelection: null } }, null),
    ).toEqual({ instanceId, model: "catalog-default" });
  });
  it("falls back to the environment default when the project provider is unavailable", () => {
    expect(
      resolve(config, {
        id: projectId,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("unavailable"),
          model: "missing",
        },
      }),
    ).toEqual(environmentSelection);
  });

  it("uses an enabled provider's catalog default before sign-in when none can run", () => {
    const providers = config.providers.map((provider) => ({
      ...provider,
      installed: false,
      availability: "unavailable" as const,
      status: "warning" as const,
      auth: { status: "unauthenticated" as const },
    }));
    const offlineConfig = {
      ...config,
      settings: { ...config.settings, defaultModelSelection: null },
      providers,
    };
    expect(resolve(offlineConfig, null)).toEqual({ instanceId, model: "catalog-default" });
    expect(
      resolve(
        {
          ...offlineConfig,
          providers: providers.map((provider) => ({ ...provider, enabled: false })),
        },
        null,
      ),
    ).toBeNull();
    expect(
      resolve(
        { ...offlineConfig, providers: providers.map((provider) => ({ ...provider, models: [] })) },
        null,
      ),
    ).toBeNull();
  });

  it("prefers a runnable model over a configured provider that needs sign-in", () => {
    const readyProvider = config.providers[0]!;
    const offlineInstanceId = ProviderInstanceId.make("offline");
    const offlineSelection = { instanceId: offlineInstanceId, model: "project-model" };
    expect(
      resolve(
        {
          ...config,
          providers: [
            {
              ...readyProvider,
              instanceId: offlineInstanceId,
              auth: { status: "unauthenticated" },
            },
            readyProvider,
          ],
        },
        { id: projectId, defaultModelSelection: offlineSelection },
      ),
    ).toEqual(environmentSelection);
  });

  it("skips hidden configured and catalog defaults before provider sign-in", () => {
    const hiddenDefaults = {
      ...config,
      settings: {
        ...config.settings,
        providerModelPreferences: {
          [instanceId]: { hiddenModels: ["environment-model", "catalog-default"], modelOrder: [] },
        },
      },
      providers: config.providers.map((provider) => ({
        ...provider,
        auth: { status: "unauthenticated" as const },
      })),
    };
    expect(resolve(hiddenDefaults, null)).toEqual({ instanceId, model: "first-model" });
  });

  it("uses the visible model behind a configured project alias", () => {
    expect(
      resolve(config, {
        id: projectId,
        defaultModelSelection: { instanceId, model: "project-alias" },
      }),
    ).toEqual(projectSelection);
  });
});

it("rejects dedupe templates without a request placeholder", () => {
  const draft = taskToDraft({ ...legacyTask, schedule: { type: "webhook", signature: null } });
  expect(scheduleFromDraft({ ...draft, replayKey: "literal" })).toBeNull();
  expect(scheduleFromDraft({ ...draft, coalesceKey: "{{body.bad" })).toBeNull();
});

// The host locale's clock for a wall time, so these pass in any locale (digits, day period, zero padding).
function clock(hour12: boolean, hour: number, minute: number) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12,
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hour, minute));
}

it("appends the server zone only to fixed-time schedule labels", () => {
  expect(scheduleLabel({ type: "fixed_time", timeOfDay: "16:31" }, "24-hour", "Etc/UTC")).toBe(
    `Daily at ${clock(false, 16, 31)} UTC`,
  );
  expect(scheduleLabel({ type: "fixed_time", timeOfDay: "09:00" }, "24-hour")).toBe(
    `Daily at ${clock(false, 9, 0)}`,
  );
  expect(scheduleLabel({ type: "interval", everyMs: 60_000 }, "24-hour", "Etc/UTC")).toBe(
    "Every 1 min",
  );
  expect(scheduleLabel({ type: "webhook", signature: null }, "24-hour", "Etc/UTC")).toBe(
    "On webhook",
  );
});

it("shows schedule times in the Time format setting", () => {
  const daily = { type: "fixed_time", timeOfDay: "17:30" } as const;
  expect(scheduleLabel(daily, "24-hour")).toBe(`Daily at ${clock(false, 17, 30)}`);
  expect(scheduleLabel(daily, "12-hour")).toBe(`Daily at ${clock(true, 17, 30)}`);
  const midnight = scheduleLabel({ type: "fixed_time", timeOfDay: "0:05" }, "24-hour");
  expect(midnight).toBe(`Daily at ${clock(false, 0, 5)}`);
  // An h24 clock would print midnight as 24:05 in both the label and the helper.
  expect(midnight).not.toContain("24");

  // A local wall time, so the label reads 17:30 in any host zone.
  const runAt = new Date(2026, 10, 20, 17, 30);
  const once = { type: "once", runAt: runAt.toISOString() } as const;
  for (const hour12 of [false, true]) {
    const dateTime = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
      hour12,
    }).format(runAt);
    expect(scheduleLabel(once, hour12 ? "12-hour" : "24-hour")).toBe(`Once, ${dateTime}`);
  }
});

describe("bot binding", () => {
  const bot: Bot = {
    id: BotId.make("night-watch"),
    name: "Night Watch",
    enabled: true,
    pinned: false,
    projectId: ProjectId.make("bot-project"),
    workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4-mini" },
    approvalMode: "auto-safe",
    interactionMode: "plan",
    canManageBots: false,
    stayInProject: true,
    limits: {},
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    soulBytes: 4,
    memoryBytes: 0,
    skills: [],
    threadTag: "bot:night-watch",
  };

  it("reads a stored bot into the draft", () => {
    const draft = taskToDraft({ ...legacyTask, botId: BotId.make("night-watch") });
    expect(draft.botId).toBe("night-watch");
    expect(draft.savedBotId).toBe("night-watch");
  });

  it("prefills run settings from the bot while keeping the schedule draft", () => {
    const before = taskToDraft(legacyTask);
    const draft = applyBotToDraft(before, bot);
    expect(draft.botId).toBe("night-watch");
    expect(draft.projectId).toBe("bot-project");
    expect(draft.modelSelection).toEqual(bot.modelSelection);
    expect(draft.runtimeMode).toBe("auto");
    expect(draft.interactionMode).toBe("plan");
    expect(draft.workspaceMode).toBe("worktree");
    expect(draft.baseRef).toBe("main");
    // The user's schedule, title, and prompt stay editable.
    expect(draft.title).toBe(legacyTask.title);
    expect(draft.prompt).toBe(legacyTask.prompt);
    expect(draft.intervalMinutes).toBe(before.intervalMinutes);
  });

  it("keeps the draft fields the bot does not own", () => {
    const rootBot = { ...bot, workspaceStrategy: { type: "root" } as const };
    const draft = applyBotToDraft(taskToDraft(legacyTask), rootBot);
    expect(draft.workspaceMode).toBe("root");
    expect(draft.baseRef).toBe("release");
  });
});

describe("applyQuickAddToDraft", () => {
  const fixedParsed = {
    ok: true as const,
    schedule: { type: "fixed_time" as const, timeOfDay: "09:00", weekdays: [1] },
    matchedPhrase: "every Monday at 9",
    suggestedTitle: "Triage issues",
    effectiveTimeZone: "Europe/Bucharest",
    timeZoneDiffers: false,
    notes: [],
    summary: "Every Monday at 09:00",
  };

  it("fills the schedule and an empty title", () => {
    const before = { ...taskToDraft(legacyTask), title: "" };
    const draft = applyQuickAddToDraft(before, fixedParsed);
    expect(draft.scheduleMode).toBe("fixed");
    expect(draft.timeOfDay).toBe("09:00");
    expect([...draft.weekdays].sort((a, b) => a - b)).toEqual([1]);
    expect(draft.title).toBe("Triage issues");
  });

  it("never overwrites a non-empty title or other run settings", () => {
    const before = taskToDraft(legacyTask);
    const draft = applyQuickAddToDraft(before, fixedParsed);
    expect(draft.title).toBe(legacyTask.title);
    expect(draft.prompt).toBe(legacyTask.prompt);
    expect(draft.projectId).toBe(before.projectId);
    expect(draft.botId).toBe(before.botId);
    expect(draft.modelSelection).toEqual(before.modelSelection);
  });

  it("maps intervals to interval minutes", () => {
    const draft = applyQuickAddToDraft(taskToDraft(legacyTask), {
      ...fixedParsed,
      schedule: { type: "interval", everyMs: 90 * 60_000 },
    });
    expect(draft.scheduleMode).toBe("interval");
    expect(draft.intervalMinutes).toBe("90");
  });

  it("maps once to the local run value and clears the saved instant", () => {
    const draft = applyQuickAddToDraft(taskToDraft(legacyTask), {
      ...fixedParsed,
      schedule: {
        type: "once",
        runAtIso: "2026-12-03T09:00:00+02:00",
        runAtLocal: "2026-12-03T09:00",
      },
    });
    expect(draft.scheduleMode).toBe("once");
    expect(draft.runAt).toBe("2026-12-03T09:00");
    expect(draft.savedRunAt).toBe("");
  });

  it("falls back to all seven weekdays when the list is empty", () => {
    const draft = applyQuickAddToDraft(taskToDraft(legacyTask), {
      ...fixedParsed,
      schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
    });
    expect([...draft.weekdays].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});
