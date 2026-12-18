import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderInstanceId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
} from "@t3tools/contracts";
import {
  changeDraftProject,
  createDraft,
  editDraft,
  scheduledTaskDefaultModel,
  DEFAULT_SCHEDULE,
  hasScheduledTaskDraftChanges,
  scheduleDraftForTask,
  scheduleFromDraft,
  selectableScheduledTaskTargets,
  unbindDraftFromThread,
  loadBalanceForTarget,
  threadModeForTarget,
} from "./scheduledTaskDraft";

describe("scheduleDraftForTask", () => {
  it("keeps a webhook signature on save without sending a secret", () => {
    const signature = {
      header: "x-hub-signature-256",
      encoding: "hex" as const,
      prefix: "sha256=",
    };
    const saved = scheduleFromDraft(
      scheduleDraftForTask({ schedule: { type: "webhook", signature } }),
    );
    expect(saved).toEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null });
    expect(saved?.type === "webhook" && saved.signature && "secret" in saved.signature).toBe(false);
  });

  it("sends dedupe settings only when the form changes them", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 120,
    };
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, dedupe } });
    expect(scheduleFromDraft(draft)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, replayKey: "{{body.delivery_id}}" })).toMatchObject({
      dedupe: { ...dedupe, replayKey: "{{body.delivery_id}}" },
    });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toStrictEqual({ type: "webhook", signature: null, maxDeliveryAgeMinutes: null, dedupe: {} });
  });

  it("round-trips webhook filters and refuses an invalid one", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.label.name", op: "in", value: ["needs review", "agent:fix"] },
    ] as const;
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, filters } });
    // Untouched rows are left out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(1) })).toMatchObject({
      filters: filters.slice(1),
    });
    expect(
      scheduleFromDraft({ ...draft, filters: [{ id: "f1", path: "", op: "exists", value: "" }] }),
    ).toBeNull();
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", ""])("rejects invalid interval minutes: %s", (intervalMinutes) => {
    expect(
      scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
    ).toBeNull();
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

describe("scheduled task run target", () => {
  it("edits a cloud task on its target and branch, and marks a target change dirty", () => {
    const draft = editDraft({
      ...legacyTask,
      target: "namespace",
      workspaceStrategy: { type: "root", branch: "release" },
    });
    expect([draft.target, draft.baseRef]).toEqual(["namespace", "release"]);
    expect(hasScheduledTaskDraftChanges(draft, { ...draft, target: "local" })).toBe(true);
    expect(hasScheduledTaskDraftChanges(draft, { ...draft, target: "namespace" })).toBe(false);
  });
});

describe("scheduled task thread mode and cloud targets", () => {
  const unbound = editDraft({ ...legacyTask, threadId: null, threadMode: "new_thread" });

  it("offers cloud kinds only to a task that starts a new thread each run", () => {
    expect(selectableScheduledTaskTargets(["local", "namespace"], unbound)).toEqual([
      "local",
      "namespace",
    ]);
    for (const threadMode of ["continue", "fresh_session"] as const) {
      expect(
        selectableScheduledTaskTargets(["local", "namespace"], { ...unbound, threadMode }),
      ).toEqual(["local"]);
    }
  });

  it("keeps cloud kinds out of reach of a task bound to a thread", () => {
    const bound = editDraft({
      ...legacyTask,
      threadId: ThreadId.make("thread-1"),
      threadMode: undefined,
    });
    expect(selectableScheduledTaskTargets(["local", "namespace"], bound)).toEqual(["local"]);
    expect(
      selectableScheduledTaskTargets(["local", "namespace"], {
        ...unbindDraftFromThread(bound),
        threadMode: "new_thread",
      }),
    ).toEqual(["local", "namespace"]);
  });

  it("keeps a host's only targets when it offers no local run", () => {
    expect(
      selectableScheduledTaskTargets(["namespace"], { ...unbound, threadMode: "continue" }),
    ).toEqual(["namespace"]);
  });

  it("saves new_thread for a cloud target whatever the draft held", () => {
    const continuing = { ...unbound, threadMode: "continue" as const };
    expect(threadModeForTarget(continuing, "namespace")).toBe("new_thread");
    expect(threadModeForTarget(continuing, "local")).toBe("continue");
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
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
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
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const resolve = scheduledTaskDefaultModel;
  it("prefers the project's configured model", () => {
    expect(resolve(config, { id: projectId, defaultModelSelection: projectSelection })).toEqual(
      projectSelection,
    );
    expect(
      resolve(
        {
          ...config,
          settings: {
            ...config.settings,
            projectSettingsOverrides: {
              [projectId]: { defaultModelSelection: projectSelection },
            },
          },
        },
        { id: projectId },
      ),
    ).toEqual(projectSelection);
  });
});

describe("scheduled task worktree base", () => {
  const rootTask = {
    id: ScheduledTaskId.make("task"),
    title: "Review issues",
    prompt: "Review open issues",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    target: "local",
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  } satisfies ScheduledTask;

  it("clears the old project's base branch and checkout when the project changes", () => {
    const other = ProjectId.make("other");
    const worktree = editDraft({
      ...rootTask,
      workspaceStrategy: { type: "worktree", baseRef: "release", startFromOrigin: false },
    });
    expect(changeDraftProject(worktree, rootTask.projectId)).toBe(worktree);
    expect(changeDraftProject(worktree, other)).toMatchObject({
      projectId: other,
      workspace: "worktree",
      baseRef: "",
      startFromOrigin: false,
    });
    const checkout = editDraft({
      ...rootTask,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/work/project-a" },
    });
    const movedCheckout = changeDraftProject(checkout, other);
    expect(movedCheckout).toMatchObject({ workspace: "existing_worktree", checkoutPath: "" });
    expect(changeDraftProject(movedCheckout, rootTask.projectId).checkoutPath).toBe(
      "/work/project-a",
    );
    const bound = editDraft({
      ...rootTask,
      threadId: ThreadId.make("thread-bound"),
      threadMode: "continue",
    });
    const moved = changeDraftProject(bound, other);
    expect(moved.threadId).toBeNull();
    expect(changeDraftProject(moved, rootTask.projectId).threadId).toBe("thread-bound");
  });
});

describe("scheduled task load balancing", () => {
  const unbound = editDraft({ ...legacyTask, threadId: null, threadMode: "new_thread" });

  it("starts off, and reads the stored flag when editing", () => {
    expect(createDraft(null, null).loadBalance).toBe(false);
    expect(unbound.loadBalance).toBe(false);
    expect(editDraft({ ...legacyTask, loadBalance: true }).loadBalance).toBe(true);
  });

  it("counts a flag change as an edit", () => {
    expect(hasScheduledTaskDraftChanges(unbound, { ...unbound, loadBalance: true })).toBe(true);
  });

  it("saves the draft value only for a local task that starts a new thread", () => {
    const on = { ...unbound, loadBalance: true };
    expect(loadBalanceForTarget(on, "local")).toBe(true);
    expect(loadBalanceForTarget(unbound, "local")).toBe(false);
    expect(loadBalanceForTarget(on, "namespace")).toBe(false);
    for (const threadMode of ["continue", "fresh_session"] as const) {
      expect(loadBalanceForTarget({ ...on, threadMode }, "local")).toBe(false);
    }
    expect(loadBalanceForTarget({ ...on, threadId: ThreadId.make("thread-1") }, "local")).toBe(
      false,
    );
  });
});
