import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { createDraft, editDraft } from "./scheduledTaskDraft";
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

describe("live update of the edited task", () => {
  const environmentId = EnvironmentId.make("environment");
  const task: ScheduledTask = {
    id: ScheduledTaskId.make("task"),
    title: "Daily summary",
    prompt: "Summarize",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: ProjectId.make("project"),
    threadId: null,
    target: "local",
    sendMode: "queue",
    workspaceStrategy: { type: "worktree", baseRef: "main" },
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
  const edit = (values: { title: string; baseRef: string }) =>
    updateScheduledTaskEditor(
      (current) => current && { ...current, draft: { ...current.draft, ...values } },
      null,
    );

  it("keeps a value put back to what the form opened with once it was changed elsewhere", () => {
    startScheduledTaskEditor({
      environmentId,
      environmentLabel: "Environment",
      draft: editDraft(task),
    });
    edit({ title: "Team summary", baseRef: "develop" });
    const elsewhere: ScheduledTask = {
      ...task,
      title: "Morning report",
      workspaceStrategy: { type: "worktree", baseRef: "release" },
    };
    rebaseScheduledTaskEditor(environmentId, elsewhere);
    edit({ title: "Daily summary", baseRef: "main" });
    // Any task's run sends the list again.
    rebaseScheduledTaskEditor(environmentId, { ...elsewhere });
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft).toMatchObject({
      title: "Daily summary",
      baseRef: "main",
    });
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
