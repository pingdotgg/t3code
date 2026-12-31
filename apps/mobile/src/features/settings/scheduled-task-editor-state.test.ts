import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { createDraft, editDraft, type ScheduledTaskDraft } from "./scheduledTaskDraft";
import {
  readScheduledTaskEditor,
  rebaseScheduledTaskEditor,
  scheduledTaskEditorSessionAtom,
  startScheduledTaskEditor,
  takeScheduledTaskNewLink,
  updateScheduledTaskEditor,
} from "./scheduled-task-editor-state";

afterEach(() => appAtomRegistry.set(scheduledTaskEditorSessionAtom, null));

describe("scheduled task voice draft", () => {
  const editor = {
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: createDraft(null, null),
  };

  it("keeps the prompt outside the screen and retains its original change baseline", () => {
    startScheduledTaskEditor(editor);
    const original = appAtomRegistry.get(scheduledTaskEditorSessionAtom)!;
    const ownerKey = `scheduled-task:${original.id}`;
    updateScheduledTaskEditor(
      (current) =>
        current && {
          ...current,
          draft: { ...current.draft, prompt: "spoken prompt" },
        },
      null,
    );

    expect(readScheduledTaskEditor(ownerKey, null)?.draft.prompt).toBe("spoken prompt");
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.initial).toBe(editor);
  });
});

describe("new scheduled task link", () => {
  const editing = {
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: createDraft(null, null),
  };
  const newTaskLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [{ name: "SettingsScheduledTasks" }, { name: "SettingsScheduledTaskNew" }],
        },
      },
    ],
  };

  it("drops the last edited task so the new-task screen starts from the default", () => {
    startScheduledTaskEditor(editing);
    expect(takeScheduledTaskNewLink(newTaskLink)).toBe(newTaskLink);
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)).toBeNull();
  });
});

it("keeps opening values chosen again after another client changed them", () => {
  const environmentId = EnvironmentId.make("environment");
  const task: ScheduledTask = {
    id: ScheduledTaskId.make("task"),
    title: "Daily summary",
    prompt: "Summarize the day",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
    projectId: ProjectId.make("project"),
    threadId: null,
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
  };
  const opened = editDraft(task);
  const edit = (patch: Partial<ScheduledTaskDraft>) =>
    updateScheduledTaskEditor(
      (current) => current && { ...current, draft: { ...current.draft, ...patch } },
      null,
    );
  startScheduledTaskEditor({ environmentId, environmentLabel: "Environment", draft: opened });
  edit({
    title: "Team summary",
    enabled: false,
    schedule: { ...opened.schedule, mode: "webhook" },
  });
  // The pause matches the user's own, which must not release it either.
  const live: ScheduledTask = {
    ...task,
    title: "Morning report",
    enabled: false,
    schedule: { type: "interval", everyMs: 7_200_000 },
  };
  rebaseScheduledTaskEditor(environmentId, live);
  edit({ title: opened.title, enabled: true, schedule: opened.schedule });
  rebaseScheduledTaskEditor(environmentId, { ...live, prompt: "Summarize the week" });
  expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft).toMatchObject({
    title: "Daily summary",
    enabled: true,
    schedule: { mode: opened.schedule.mode, timeOfDay: "09:00" },
    prompt: "Summarize the week",
  });
});
