import { describe, expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskId,
  type ServerConfig,
  ThreadId,
} from "@t3tools/contracts";

import {
  changeDraftProject,
  createDraft,
  editDraft,
  hasScheduledTaskDraftChanges,
  moveDraftToThread,
  rebaseDraftOnTask,
  scheduledTaskDefaultModel,
  unbindDraftFromThread,
} from "./scheduledTaskDraft.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const thread1 = ThreadId.make("thread-1");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

describe("scheduledTaskDraft", () => {
  it("defaults new drafts to a new worktree starting from origin in full-access mode", () => {
    const draft = createDraft(projectA, selection);
    expect(draft.workspace).toBe("worktree");
    expect(draft.startFromOrigin).toBe(true);
    expect(draft.threadMode).toBe("new_thread");
    expect(draft.runtimeMode).toBe("full-access");
  });

  it("binds a thread and switches new_thread mode to continue", () => {
    const draft = createDraft(projectA, selection);
    const bound = moveDraftToThread(draft, { id: thread1, projectId: projectB });
    expect(bound.threadId).toBe(thread1);
    expect(bound.projectId).toBe(projectB);
    expect(bound.threadMode).toBe("continue");
  });

  it("unbinds a thread and moves root checkouts back to a fresh worktree", () => {
    const bound = {
      ...moveDraftToThread(createDraft(projectA, selection), { id: thread1, projectId: projectA }),
      workspace: "root" as const,
      startFromOrigin: false,
    };
    const unbound = unbindDraftFromThread(bound);
    expect(unbound.threadId).toBeNull();
    expect(unbound.workspace).toBe("worktree");
    expect(unbound.startFromOrigin).toBe(true);
  });

  it("clears branch, checkout path, and thread when changing projects", () => {
    const draft = {
      ...moveDraftToThread(createDraft(projectA, selection), { id: thread1, projectId: projectA }),
      baseRef: "develop",
      checkoutPath: "/repo/wt",
    };
    const changed = changeDraftProject(draft, projectB);
    expect(changed.projectId).toBe(projectB);
    expect(changed.threadId).toBeNull();
    expect(changed.baseRef).toBe("");
    expect(changed.checkoutPath).toBe("");
  });

  it("restores the saved thread and checkout when the project changes back", () => {
    const task = {
      id: ScheduledTaskId.make("task"),
      title: "Review issues",
      prompt: "Review open issues",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: projectA,
      threadId: thread1,
      threadMode: "continue",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/wt" },
      modelSelection: selection,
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
    const moved = changeDraftProject(editDraft(task), projectB);
    expect(moved).toMatchObject({ threadId: null, checkoutPath: "" });
    expect(changeDraftProject(moved, projectA)).toMatchObject({
      threadId: thread1,
      checkoutPath: "/repo/wt",
    });
    expect(changeDraftProject({ ...moved, threadMode: "new_thread" }, projectA)).toMatchObject({
      threadId: null,
      checkoutPath: "/repo/wt",
    });
  });

  it("adopts remote changes to untouched fields and keeps local edits", () => {
    const task = {
      id: ScheduledTaskId.make("task"),
      title: "Review issues",
      prompt: "Review open issues",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: projectA,
      threadId: null,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
      modelSelection: selection,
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
    const remote = {
      ...task,
      runtimeMode: "approval-required",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
    } as const;
    const edited = { ...rebaseDraftOnTask(editDraft(task), remote), prompt: "Edited prompt" };
    expect(edited).toMatchObject({ runtimeMode: "approval-required", enabled: false });
    expect(edited.schedule.intervalMinutes).toBe("60");

    const filters = [{ path: "headers.x-github-event", op: "equals", value: "push" }] as const;
    const webhook = { ...task, schedule: { type: "webhook", signature: null, filters } } as const;
    const limited = { ...webhook, schedule: { ...webhook.schedule, maxDeliveryAgeMinutes: 5 } };
    const untouched = rebaseDraftOnTask(editDraft(webhook), limited);
    expect(untouched.schedule.maxDeliveryAgeMinutes).toBe("5");

    const local = {
      ...editDraft(task),
      prompt: "Local prompt",
      runtimeMode: "auto-accept-edits",
    } as const;
    expect(rebaseDraftOnTask(local, { ...remote, prompt: "Remote prompt" })).toMatchObject({
      prompt: "Local prompt",
      runtimeMode: "auto-accept-edits",
      enabled: false,
      task: { prompt: "Remote prompt" },
    });

    const otherThread = ThreadId.make("thread-2");
    const pickedThread = {
      ...editDraft(task),
      threadId: otherThread,
      threadMode: "continue",
    } as const;
    expect(rebaseDraftOnTask(pickedThread, { ...task, projectId: projectB })).toMatchObject({
      projectId: projectA,
      threadId: otherThread,
    });

    const unbound = { ...task, threadMode: "continue" } as const;
    const worktree = { ...editDraft(unbound), workspace: "worktree" } as const;
    expect(rebaseDraftOnTask(worktree, { ...unbound, threadId: thread1 })).toMatchObject({
      workspace: "worktree",
      threadId: thread1,
    });
  });

  it("keeps a default model saved as the alias of the provider's default", () => {
    const antigravity = ProviderInstanceId.make("antigravity");
    const saved = {
      instanceId: antigravity,
      model: ANTIGRAVITY_DEFAULT_MODEL,
      options: [{ id: "thought_level", value: "high" }],
    };
    const config = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: saved,
        providerInstances: { [antigravity]: { driver: "antigravity", enabled: true } },
      },
      providers: [
        {
          instanceId: antigravity,
          driver: "antigravity",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [
            { slug: "gemini-3.8-flash", name: "Flash", isCustom: false, capabilities: null },
            {
              slug: "gemini-4-carbon",
              name: "Carbon",
              isCustom: false,
              isDefault: true,
              aliases: [ANTIGRAVITY_DEFAULT_MODEL],
              capabilities: null,
            },
          ],
        },
      ],
    } as unknown as ServerConfig;
    expect(scheduledTaskDefaultModel(config, null)).toEqual(saved);
  });

  it("detects draft changes accurately", () => {
    const initial = createDraft(projectA, selection);
    expect(hasScheduledTaskDraftChanges(initial, { ...initial })).toBe(false);
    expect(
      hasScheduledTaskDraftChanges(initial, { ...initial, runtimeMode: "approval-required" }),
    ).toBe(true);
  });
});
