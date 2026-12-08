import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  matchesScheduledTaskScope,
  scheduleFromDraft,
  scheduleLabel,
  taskToDraft,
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
    title: "T3 Code",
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
    { search: { project: "missing" }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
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

describe("fixed-time scheduled tasks", () => {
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

function clock(hour12: boolean, hour: number, minute: number) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12,
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hour, minute));
}

describe("interval time windows", () => {
  it("keeps an interval without a window unchanged", () => {
    const draft = taskToDraft(legacyTask);
    expect(draft.intervalWindowEnabled).toBe(false);
    expect(draft.weekdays.size).toBe(7);
    expect(draft.intervalWindowStart).toBe("10:00");
    expect(draft.intervalWindowEnd).toBe("20:00");
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 60_000 });
    expect(scheduleFromDraft(draft)).not.toHaveProperty("window");
    expect(scheduleLabel({ type: "interval", everyMs: 60_000 }, "24-hour")).toBe("Every 1 min");
    expect(scheduleLabel({ type: "interval", everyMs: 3_600_000 }, "24-hour")).toBe("Every 60 min");
    expect(scheduleLabel({ type: "interval", everyMs: 30_000 }, "24-hour")).toBe("Every 30 sec");
  });

  it("encodes a window's start, end, and weekdays, and restores them", () => {
    const window = { start: "10:00", end: "20:00", weekdays: [1, 2, 3, 4, 5] };
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "interval", everyMs: 3_600_000, window },
    });
    expect(draft.intervalWindowEnabled).toBe(true);
    expect(draft.intervalWindowStart).toBe("10:00");
    expect(draft.intervalWindowEnd).toBe("20:00");
    expect([...draft.weekdays].toSorted()).toEqual([1, 2, 3, 4, 5]);
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 3_600_000, window });
    expect(scheduleFromDraft({ ...draft, weekdays: new Set([3, 1]) })).toEqual({
      type: "interval",
      everyMs: 3_600_000,
      window: { start: "10:00", end: "20:00", weekdays: [1, 3] },
    });
    expect(scheduleLabel({ type: "interval", everyMs: 3_600_000, window }, "24-hour")).toBe(
      "Every 60 min, Mon–Fri 10:00–20:00",
    );
    expect(
      scheduleLabel(
        {
          type: "interval",
          everyMs: 3_600_000,
          window: { start: "10:00", end: "20:00", weekdays: [3, 1] },
        },
        "24-hour",
      ),
    ).toBe("Every 60 min, Mon, Wed 10:00–20:00");
    expect(scheduleFromDraft({ ...draft, intervalWindowEnd: "10:00" })).toBeNull();
    expect(scheduleFromDraft({ ...draft, intervalWindowEnd: "09:00" })).toBeNull();
  });

  it("omits weekdays when every day is selected and drops the window when it is off", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: {
        type: "interval",
        everyMs: 3_600_000,
        window: { start: "10:00", end: "20:00" },
      },
    });
    const daily = {
      type: "interval" as const,
      everyMs: 3_600_000,
      window: { start: "10:00", end: "20:00" },
    };
    expect(draft.weekdays.size).toBe(7);
    expect(scheduleFromDraft(draft)).toEqual(daily);
    expect(scheduleFromDraft({ ...draft, weekdays: new Set() })).toBeNull();
    expect(scheduleFromDraft({ ...draft, intervalWindowEnabled: false })).toEqual({
      type: "interval",
      everyMs: 3_600_000,
    });
    expect(scheduleLabel(daily, "24-hour")).toBe("Every 60 min, every day 10:00–20:00");
    expect(scheduleLabel(daily, "12-hour", "Etc/UTC")).toBe(
      `Every 60 min, every day ${clock(true, 10, 0)}–${clock(true, 20, 0)} UTC`,
    );
    expect(
      scheduleLabel(
        {
          ...daily,
          window: { start: "10:00", end: "20:00", weekdays: [] },
        },
        "24-hour",
      ),
    ).toBe("Every 60 min, every day 10:00–20:00");
    expect(
      scheduleLabel(
        {
          ...daily,
          window: { start: "10:00", end: "20:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
        },
        "24-hour",
      ),
    ).toBe("Every 60 min, every day 10:00–20:00");
  });
});
