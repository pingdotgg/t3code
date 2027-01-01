import {
  EnvironmentId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";
import {
  changeDraftProject,
  matchesScheduledTaskScope,
  rebaseTaskDraft,
  scheduleFromDraft,
  scheduledTaskDestinationRules,
  scheduledTaskLoadBalance,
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
  target: "local",
  sendMode: "queue",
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
  it("restores the saved thread and checkout when the project changes back", () => {
    const task: ScheduledTask = {
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      threadMode: "continue",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/repos/checkout" },
    };
    const moved = changeDraftProject(taskToDraft(task), "project:other", task);
    expect(moved.threadId).toBe("");
    const restored = changeDraftProject(moved, task.projectId, task);
    expect(restored.threadId).toBe("thread:bound");
    expect(restored.existingWorktreePath).toBe("/repos/checkout");
    expect(
      changeDraftProject({ ...moved, threadMode: "new_thread" }, task.projectId, task),
    ).toMatchObject({ threadId: "", existingWorktreePath: "/repos/checkout" });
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

  it("saves the time changed elsewhere while the user was looking at another schedule type", () => {
    const daily = (timeOfDay: string): ScheduledTask => ({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay },
    });
    const base = taskToDraft(daily("09:00"));
    const updated = daily("14:00");
    const { draft } = rebaseTaskDraft(
      { base, draft: { ...base, scheduleMode: "interval" } },
      updated,
    );
    expect(draft.scheduleMode).toBe("interval");
    expect(scheduleFromDraft({ ...draft, scheduleMode: "fixed", title: "Renamed" })).toEqual(
      updated.schedule,
    );
  });
});

it("merges days changed elsewhere into an open form unless its days were edited", () => {
  const at = (weekdays: number[]): ScheduledTask => ({
    ...legacyTask,
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays },
  });
  const opened = taskToDraft(at([1, 2]));
  const days = (draft: typeof opened) =>
    rebaseTaskDraft({ base: opened, draft }, at([5])).draft.weekdays;
  expect(days({ ...opened, title: "Renamed" })).toEqual(new Set([5]));
  expect(days({ ...opened, weekdays: new Set([1, 3]) })).toEqual(new Set([1, 3]));
});

it("keeps a value put back to what the form opened with once it was changed elsewhere", () => {
  const opened = taskToDraft(legacyTask);
  const elsewhere: ScheduledTask = {
    ...legacyTask,
    title: "Morning report",
    threadMode: "fresh_session",
    workspaceStrategy: { type: "worktree", baseRef: "main" },
  };
  const edited = rebaseTaskDraft(
    {
      base: opened,
      draft: { ...opened, title: "Team summary", threadMode: "continue", baseRef: "develop" },
    },
    elsewhere,
  );
  const restored = {
    ...edited,
    draft: {
      ...edited.draft,
      title: opened.title,
      threadMode: opened.threadMode,
      baseRef: opened.baseRef,
    },
  };
  // Any task's run sends the list again.
  expect(rebaseTaskDraft(restored, { ...elsewhere }).draft).toMatchObject({
    title: opened.title,
    threadMode: opened.threadMode,
    baseRef: "release",
  });
  // A field put back before anyone else changed it is untouched and still follows.
  const untouched = rebaseTaskDraft(
    { base: opened, draft: { ...opened, title: "Team summary" } },
    { ...legacyTask },
  );
  expect(rebaseTaskDraft({ ...untouched, draft: opened }, elsewhere).draft.title).toBe(
    "Morning report",
  );
});

it("follows a field changed elsewhere when only its neighbour was edited here", () => {
  const opened = taskToDraft(legacyTask);
  const branch = (baseRef: string, projectId = legacyTask.projectId): ScheduledTask => ({
    ...legacyTask,
    projectId,
    workspaceStrategy: { type: "worktree", baseRef },
  });
  // Same group: the toggle was edited here and put back, the branch changed elsewhere.
  const toggled = rebaseTaskDraft(
    { base: opened, draft: { ...opened, startFromOrigin: !opened.startFromOrigin } },
    branch("dev"),
  );
  expect(toggled.draft.baseRef).toBe("release");
  const restored = {
    ...toggled,
    draft: { ...toggled.draft, startFromOrigin: opened.startFromOrigin },
  };
  expect(rebaseTaskDraft(restored, branch("dev")).draft.baseRef).toBe("dev");
  // The checkout joins the destination only while the projects differ.
  const moved = rebaseTaskDraft(
    { base: opened, draft: { ...opened, threadMode: "continue" } },
    branch("release", ProjectId.make("other")),
  );
  expect(rebaseTaskDraft(moved, branch("dev")).draft).toMatchObject({
    threadMode: "continue",
    baseRef: "dev",
  });
  // Picking another project clears the branch: that is no edit of the opening project's branch.
  const away = rebaseTaskDraft(
    { base: opened, draft: changeDraftProject(opened, "project:other", legacyTask) },
    branch("dev"),
  );
  const back = rebaseTaskDraft(away, branch("release"));
  const returned = {
    ...back,
    draft: changeDraftProject(back.draft, legacyTask.projectId, branch("release")),
  };
  expect(rebaseTaskDraft(returned, branch("hotfix")).draft.baseRef).toBe("hotfix");
});

it("keeps an edited schedule put back after its type was changed elsewhere", () => {
  const opened = taskToDraft(legacyTask);
  const elsewhere: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
  };
  const edited = rebaseTaskDraft(
    { base: opened, draft: { ...opened, intervalMinutes: "30" } },
    elsewhere,
  );
  const restored = {
    ...edited,
    draft: { ...edited.draft, intervalMinutes: opened.intervalMinutes },
  };
  expect(scheduleFromDraft(rebaseTaskDraft(restored, { ...elsewhere }).draft)).toEqual(
    legacyTask.schedule,
  );
});

describe("one-time scheduled tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the offset of an edited run time when the time was also changed elsewhere", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const once = (runAt: string): ScheduledTask => ({
      ...legacyTask,
      schedule: { type: "once", runAt },
    });
    // The second 01:30 of the night the clocks go back.
    const base = taskToDraft(once("2027-11-07T09:30:00.000Z"));
    const { draft } = rebaseTaskDraft(
      { base, draft: { ...base, runAt: "2027-11-07T01:35" } },
      once("2027-11-06T19:00:00.000Z"),
    );
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt: "2027-11-07T09:35:00.000Z" });
  });

  it("round-trips the run time through the local date-time input", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...legacyTask, schedule: { type: "once", runAt } });
    expect(draft.scheduleMode).toBe("once");
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt });
    vi.stubEnv("TZ", "America/New_York");
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).toEqual({ type: "once", runAt });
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
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
    });
  });

  it("omits untouched dedupe settings when renaming a webhook", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 120,
    };
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, dedupe },
    });
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).toStrictEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds: "240" })).toMatchObject({
      dedupe: { ...dedupe, coalesceWindowSeconds: 240 },
    });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toStrictEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null, dedupe: {} });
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

  it("keeps untouched legacy filter paths when editing other fields, but rejects submitting them", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: {
        type: "webhook",
        signature,
        filters: [{ path: "body.action.", op: "exists" }],
      },
    });
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, title: "Renamed" }, undefined, true)).toBeNull();
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [...draft.filters, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
    ).toBeNull();
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
  });
});

describe("scheduledTaskDestinationRules", () => {
  it("lets a local task pick any thread mode and offers cloud targets only for a new thread", () => {
    expect(
      scheduledTaskDestinationRules({ threadId: "", threadMode: "new_thread", cloud: false }),
    ).toEqual({
      cloudTargetsAllowed: true,
      allowedThreadModes: ["new_thread", "continue", "fresh_session"],
      threadMode: "new_thread",
      loadBalanceOffered: true,
    });
    expect(
      scheduledTaskDestinationRules({ threadId: "", threadMode: "fresh_session", cloud: false }),
    ).toMatchObject({ cloudTargetsAllowed: false, threadMode: "fresh_session" });
  });

  it("rules cloud targets out for a bound thread", () => {
    expect(
      scheduledTaskDestinationRules({
        threadId: "thread-1",
        threadMode: "new_thread",
        cloud: false,
      }).cloudTargetsAllowed,
    ).toBe(false);
  });

  it("limits a cloud target to a new thread whatever the draft held", () => {
    expect(
      scheduledTaskDestinationRules({ threadId: "", threadMode: "continue", cloud: true }),
    ).toMatchObject({ allowedThreadModes: ["new_thread"], threadMode: "new_thread" });
  });
});

describe("scheduled task load balancing", () => {
  const draft = taskToDraft(legacyTask);

  it("starts off, and reads the stored flag when editing", () => {
    expect(draft.loadBalance).toBe(false);
    expect(taskToDraft({ ...legacyTask, loadBalance: true }).loadBalance).toBe(true);
  });

  it("offers the switch only to a local task that starts a new thread", () => {
    const rules = (threadId: string, threadMode: "new_thread" | "continue", cloud: boolean) =>
      scheduledTaskDestinationRules({ threadId, threadMode, cloud }).loadBalanceOffered;
    expect(rules("", "new_thread", false)).toBe(true);
    expect(rules("", "new_thread", true)).toBe(false);
    expect(rules("", "continue", false)).toBe(false);
    expect(rules("thread-1", "new_thread", false)).toBe(false);
  });

  it("saves the draft value when offered and false otherwise", () => {
    const on = { ...draft, loadBalance: true, cloud: false };
    expect(scheduledTaskLoadBalance(on)).toBe(true);
    expect(scheduledTaskLoadBalance({ ...on, loadBalance: false })).toBe(false);
    expect(scheduledTaskLoadBalance({ ...on, cloud: true })).toBe(false);
    expect(scheduledTaskLoadBalance({ ...on, threadMode: "continue" })).toBe(false);
    expect(scheduledTaskLoadBalance({ ...on, threadMode: "fresh_session" })).toBe(false);
  });
});
