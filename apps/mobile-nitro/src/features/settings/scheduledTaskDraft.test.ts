import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  EnvironmentId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { cannotInheritWebhookSettings } from "@t3tools/client-runtime/scheduled-task-webhook";

import {
  changeDraftProject,
  createDraft,
  editDraft,
  hasScheduledTaskDraftChanges,
  rebaseScheduledTaskEditorSession,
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

  it("keeps a value put back to what the form opened with once it was changed elsewhere", () => {
    const opened = editorSession(task);
    const elsewhere = {
      ...task,
      title: "Morning report",
      runtimeMode: "approval-required",
    } satisfies ScheduledTask;
    const edited = rebaseScheduledTaskEditorSession(
      { ...opened, draft: { ...opened.draft, title: "Team summary" } },
      elsewhere,
    );
    const restored = { ...edited, draft: { ...edited.draft, title: opened.draft.title } };
    // Any task's run sends the list again.
    expect(rebaseScheduledTaskEditorSession(restored, { ...elsewhere }).draft).toMatchObject({
      title: opened.draft.title,
      runtimeMode: "approval-required",
    });
  });

  it("merges an interval window saved elsewhere unless the window was edited", () => {
    const opened = editorSession(task);
    const remote = {
      ...task,
      schedule: {
        type: "interval" as const,
        everyMs: 60_000,
        window: { start: "09:00", end: "17:00", weekdays: [1, 5] },
      },
    };
    expect(
      scheduleFromDraft(rebaseScheduledTaskEditorSession(opened, remote).draft.schedule),
    ).toEqual(remote.schedule);
    const local = {
      ...opened,
      draft: {
        ...opened.draft,
        schedule: {
          ...opened.draft.schedule,
          intervalWindowEnabled: true,
          intervalWindowStart: "10:00",
          intervalWindowEnd: "18:00",
        },
      },
    };
    expect(
      scheduleFromDraft(rebaseScheduledTaskEditorSession(local, remote).draft.schedule),
    ).toEqual({ type: "interval", everyMs: 60_000, window: { start: "10:00", end: "18:00" } });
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
    // A later update of another field must not take the restored values for untouched ones.
    const renamed = rebaseScheduledTaskEditorSession(reverted, { ...remote, title: "Renamed" });
    expect(scheduleFromDraft(renamed.draft.schedule)).toMatchObject({
      dedupe: { replayKey: "{{headers.delivery-id}}" },
      filters: [{ path: "body.action", op: "equals", value: "opened" }],
    });
  });

  it("saves the webhook settings the form shows after the schedule type changed elsewhere", () => {
    const filters = [{ path: "body.action", op: "equals", value: "opened" }] as const;
    const dedupe = { replayKey: "{{headers.delivery-id}}" };
    const webhook = {
      ...task,
      schedule: { type: "webhook", signature: null, filters, dedupe },
    } satisfies ScheduledTask;
    const toSave = (session: ReturnType<typeof editorSession>, live: ScheduledTask) => {
      const rebased = rebaseScheduledTaskEditorSession(session, live);
      return scheduleFromDraft(
        rebased.draft.schedule,
        cannotInheritWebhookSettings(rebased.base.schedule.mode, live.schedule.type),
      );
    };

    // The server dropped the filters and key with the webhook, so leaving them out loses them.
    const openedWebhook = editorSession(webhook);
    const aged = {
      ...openedWebhook,
      draft: {
        ...openedWebhook.draft,
        schedule: { ...openedWebhook.draft.schedule, maxDeliveryAgeMinutes: "5" },
      },
    };
    expect(toSave(aged, task)).toMatchObject({ maxDeliveryAgeMinutes: 5, filters, dedupe });
    // Still a webhook on both sides: untouched settings stay out, so the server keeps its own.
    expect(toSave(aged, webhook)).toStrictEqual({
      type: "webhook",
      signature: null,
      maxDeliveryAgeMinutes: 5,
    });

    // Switched to a blank webhook here while another device saved a populated one: blanks clear it.
    const openedInterval = editorSession(task);
    const switched = {
      ...openedInterval,
      draft: {
        ...openedInterval.draft,
        schedule: { ...openedInterval.draft.schedule, mode: "webhook" as const },
      },
    };
    expect(toSave(switched, webhook)).toMatchObject({ filters: [], dedupe: {} });
    // Typed to match that webhook: still sent, since it may be gone when the save arrives.
    const typed = {
      ...switched,
      draft: {
        ...switched.draft,
        schedule: {
          ...switched.draft.schedule,
          replayKey: dedupe.replayKey,
          filters: editDraft(webhook).schedule.filters,
        },
      },
    };
    expect(toSave(typed, webhook)).toMatchObject({ filters, dedupe });
  });
});
