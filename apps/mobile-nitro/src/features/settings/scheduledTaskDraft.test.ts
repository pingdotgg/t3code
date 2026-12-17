import { describe, expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  EnvironmentId,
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
  rebaseScheduledTaskEditorSession,
  scheduledTaskDefaultModel,
  unbindDraftFromThread,
} from "./scheduledTaskDraft.ts";
import { scheduleFromDraft } from "./scheduledTaskForm.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const thread1 = ThreadId.make("thread-1");
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const task = {
  id: ScheduledTaskId.make("task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: projectA,
  threadId: thread1,
  threadMode: "continue",
  sendMode: "queue",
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

function editorSession(saved: ScheduledTask) {
  const draft = editDraft(saved);
  return { key: "session", environmentId: EnvironmentId.make("env"), draft, base: draft };
}

describe("scheduledTaskDraft", () => {
  it("defaults new drafts to a new worktree starting from origin in full-access mode", () => {
    const draft = createDraft(projectA, selection);
    expect(draft.workspace).toBe("worktree");
    expect(draft.startFromOrigin).toBe(true);
    expect(draft.threadMode).toBe("new_thread");
    expect(draft.runtimeMode).toBe("full-access");
  });

  it("unbinds a thread and moves root checkouts back to a fresh worktree", () => {
    const bound = {
      ...createDraft(projectA, selection),
      threadId: thread1,
      threadMode: "continue" as const,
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
      ...createDraft(projectA, selection),
      threadId: thread1,
      threadMode: "continue" as const,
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

  it("keeps what the user changed when the task is updated elsewhere", () => {
    const opened = editorSession({ ...task, threadId: null });
    const edited = {
      ...opened,
      draft: { ...opened.draft, prompt: "Check all open tickets", enabled: false },
    };
    const paused = rebaseScheduledTaskEditorSession(edited, {
      ...task,
      enabled: false,
      title: "Triage",
      sendMode: "auto",
    });
    expect(paused.draft).toMatchObject({
      prompt: "Check all open tickets",
      title: "Triage",
      sendMode: "auto",
      enabled: false,
      threadId: thread1,
    });
    // The server reaching the user's value and leaving it again does not undo their choice.
    expect(rebaseScheduledTaskEditorSession(paused, task).draft).toMatchObject({
      prompt: "Check all open tickets",
      title: "Review issues",
      enabled: false,
    });
  });

  it("keeps a checkout saved elsewhere out of a project chosen here", () => {
    const rooted = {
      ...task,
      threadId: null,
      threadMode: "new_thread",
      workspaceStrategy: { type: "root" },
    } satisfies ScheduledTask;
    const opened = editorSession(rooted);
    const rebased = rebaseScheduledTaskEditorSession(
      { ...opened, draft: changeDraftProject(opened.draft, projectB) },
      { ...rooted, workspaceStrategy: { type: "existing_worktree", worktreePath: "/repo/wt" } },
    );
    expect(rebased.draft).toMatchObject({
      projectId: projectB,
      workspace: "root",
      checkoutPath: "",
    });
  });

  it("keeps webhook settings saved elsewhere while its filters are being edited", () => {
    const webhook = {
      ...task,
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action", op: "equals", value: "opened" }],
      },
    } satisfies ScheduledTask;
    const opened = editorSession(webhook);
    const filters = opened.draft.schedule.filters.map((filter) => ({
      ...filter,
      value: "reopened",
    }));
    const dedupe = { replayKey: "{{headers.delivery-id}}" };
    const rebased = rebaseScheduledTaskEditorSession(
      { ...opened, draft: { ...opened.draft, schedule: { ...opened.draft.schedule, filters } } },
      { ...webhook, schedule: { ...webhook.schedule, maxDeliveryAgeMinutes: 5, dedupe } },
    );
    expect(rebased.draft.schedule).toMatchObject({
      maxDeliveryAgeMinutes: "5",
      replayKey: dedupe.replayKey,
      filters,
    });
    expect(scheduleFromDraft(rebased.draft.schedule)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: 5,
      filters: [{ path: "body.action", op: "equals", value: "reopened" }],
    });
  });

  it("sends reverted webhook fields after concurrent remote edits", () => {
    const webhook = {
      ...task,
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action", op: "equals", value: "opened" }],
        dedupe: { replayKey: "{{headers.delivery-id}}" },
      },
    } satisfies ScheduledTask;
    const opened = editorSession(webhook);
    const local = {
      ...opened,
      draft: {
        ...opened.draft,
        schedule: {
          ...opened.draft.schedule,
          filters: opened.draft.schedule.filters.map((filter) => ({
            ...filter,
            value: "local",
          })),
          replayKey: "{{headers.local-id}}",
        },
      },
    };
    const remote = {
      ...webhook,
      schedule: {
        ...webhook.schedule,
        filters: [{ path: "body.action", op: "equals", value: "remote" }],
        dedupe: { replayKey: "{{headers.remote-id}}" },
      },
    } satisfies ScheduledTask;
    const rebased = rebaseScheduledTaskEditorSession(local, remote);
    const reverted = {
      ...rebased,
      draft: {
        ...rebased.draft,
        schedule: {
          ...rebased.draft.schedule,
          filters: opened.draft.schedule.filters,
          replayKey: opened.draft.schedule.replayKey,
        },
      },
    };
    expect(scheduleFromDraft(reverted.draft.schedule)).toMatchObject({
      dedupe: { replayKey: "{{headers.delivery-id}}" },
      filters: [{ path: "body.action", op: "equals", value: "opened" }],
    });
  });

  it("keeps webhook filters and dedupe in sync with save after schedule mode changes", () => {
    const opened = editorSession(task);
    const localWebhook = {
      ...opened,
      draft: { ...opened.draft, schedule: { ...opened.draft.schedule, mode: "webhook" as const } },
    };
    const remoteWebhook = {
      ...task,
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action", op: "equals", value: "remote" }],
        dedupe: {
          replayKey: "{{headers.remote-id}}",
          coalesceKey: "{{body.id}}",
          coalesceWindowSeconds: 60,
        },
      },
    } satisfies ScheduledTask;
    const rebased = rebaseScheduledTaskEditorSession(localWebhook, remoteWebhook);
    expect(scheduleFromDraft(rebased.draft.schedule)).toMatchObject({
      type: "webhook",
      filters: [],
      dedupe: {},
    });

    // If the server leaves webhook mode while the user keeps editing it, save still sends kept fields.
    const openedWebhook = editorSession(remoteWebhook);
    const editedWebhook = {
      ...openedWebhook,
      draft: {
        ...openedWebhook.draft,
        schedule: { ...openedWebhook.draft.schedule, maxDeliveryAgeMinutes: "5" },
      },
    };
    const rebasedAfterInterval = rebaseScheduledTaskEditorSession(editedWebhook, task);
    expect(scheduleFromDraft(rebasedAfterInterval.draft.schedule)).toMatchObject({
      type: "webhook",
      maxDeliveryAgeMinutes: 5,
      filters: remoteWebhook.schedule.filters,
      dedupe: remoteWebhook.schedule.dedupe,
    });

    // Undoing the edit releases the draft even though its saved fields followed the server.
    const reverted = {
      ...rebasedAfterInterval,
      draft: {
        ...rebasedAfterInterval.draft,
        schedule: {
          ...rebasedAfterInterval.draft.schedule,
          maxDeliveryAgeMinutes: rebasedAfterInterval.base.schedule.maxDeliveryAgeMinutes,
        },
      },
    };
    const slower = { ...task, schedule: { type: "interval", everyMs: 120_000 } } as const;
    expect(
      scheduleFromDraft(rebaseScheduledTaskEditorSession(reverted, slower).draft.schedule),
    ).toStrictEqual(slower.schedule);

    // A webhook draft round-tripping through another mode still adopts new remote filters and dedupe.
    const openedWebhookTask = {
      ...task,
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action", op: "equals", value: "opened" }],
        dedupe: { replayKey: "{{headers.opened-id}}" },
      },
    } satisfies ScheduledTask;
    const openedEmpty = editorSession(openedWebhookTask);
    const editedEmpty = {
      ...openedEmpty,
      draft: {
        ...openedEmpty.draft,
        schedule: { ...openedEmpty.draft.schedule, maxDeliveryAgeMinutes: "5" },
      },
    };
    const roundTripped = rebaseScheduledTaskEditorSession(
      rebaseScheduledTaskEditorSession(editedEmpty, task),
      remoteWebhook,
    );
    expect(roundTripped.draft.schedule).toMatchObject({
      replayKey: remoteWebhook.schedule.dedupe.replayKey,
      coalesceKey: remoteWebhook.schedule.dedupe.coalesceKey,
      coalesceWindowSeconds: "60",
      filters: [{ path: "body.action", op: "equals", value: "remote" }],
    });
    expect(scheduleFromDraft(roundTripped.draft.schedule)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: 5,
    });
  });
});
