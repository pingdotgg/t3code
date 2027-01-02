import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { vi } from "vite-plus/test";

import type * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import { draftToUpsert, newTaskDraft, taskToDraft, type TaskDraft } from "./DataScheduledTasks.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env-1");

const project = {
  id: ProjectId.make("proj-1"),
  environmentId: ENVIRONMENT_ID,
  title: "codething-mvp",
  workspaceRoot: "/workspace/codething-mvp",
  defaultProvider: ProviderInstanceId.make("codex"),
  defaultModel: "gpt-5.5",
};

it("scheduled tasks: a new task starts on the model every client picks (#61425)", () => {
  const claude = ProviderInstanceId.make("claudeAgent");
  const source = {
    environmentId: ENVIRONMENT_ID,
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: { instanceId: claude, model: "claude-environment" },
    },
    providers: [
      {
        instanceId: claude,
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [{ slug: "claude-environment", name: "Environment", isCustom: false }],
      },
    ],
  } as unknown as SettingsDataApi.DataScheduledTaskModelSource;
  const pick = (draft: TaskDraft) => [draft.modelInstanceId, draft.model];
  // The project's default names a provider that cannot run here, so the environment's wins.
  assert.deepStrictEqual(pick(newTaskDraft(project, source)), [claude, "claude-environment"]);
  assert.deepStrictEqual(pick(newTaskDraft(undefined, source)), [claude, "claude-environment"]);
  // Another environment's project keeps its own default until its settings are read.
  const elsewhere = { ...project, environmentId: EnvironmentId.make("elsewhere") };
  assert.deepStrictEqual(pick(newTaskDraft(elsewhere, source)), [
    project.defaultProvider,
    project.defaultModel,
  ]);
});

it("scheduled tasks: a new task runs on weekdays and names what is missing as apps/web does", () => {
  const draft = newTaskDraft(project);
  assert.deepStrictEqual(draft.weekdays, [1, 2, 3, 4, 5]);
  assert.strictEqual(draft.intervalMinutes, "15");

  const incomplete = draftToUpsert(draft, false);
  assert.deepStrictEqual("problems" in incomplete ? incomplete.problems : [], [
    {
      title: "Scheduled task is incomplete",
      description: "Add a title, prompt, project, and model.",
    },
  ]);

  // No day picked runs every day.
  const everyDay = draftToUpsert(
    { ...draft, title: "Triage", prompt: "Look at new issues", weekdays: [] },
    false,
  );
  assert.deepStrictEqual("input" in everyDay ? everyDay.input.schedule : null, {
    type: "fixed_time",
    timeOfDay: "09:00",
  });

  // The gate script goes only to an environment that saves it; a blank one clears it.
  const gated = {
    ...draft,
    title: "Triage",
    prompt: "Look at new issues",
    gateScript: " test -f x ",
  };
  const offered = draftToUpsert(gated, false, undefined, true);
  assert.strictEqual("input" in offered ? offered.input.gateScript : undefined, "test -f x");
  const older = draftToUpsert(gated, false);
  assert.isFalse("input" in older && "gateScript" in older.input);
  const cleared = draftToUpsert({ ...gated, gateScript: "  " }, false, undefined, true);
  assert.isNull("input" in cleared ? cleared.input.gateScript : undefined);
});

it("scheduled tasks: renaming a webhook task leaves its stored dedupe settings alone, as apps/web", () => {
  const saved = {
    replayKey: "{{headers.delivery-id}}",
    coalesceKey: "{{body.id}}",
    coalesceWindowSeconds: "120",
  };
  const draft = {
    ...newTaskDraft(project),
    title: "Triage",
    prompt: "Look at new issues",
    scheduleMode: "webhook" as const,
    ...saved,
    savedReplayKey: saved.replayKey,
    savedCoalesceKey: saved.coalesceKey,
    savedCoalesceWindowSeconds: saved.coalesceWindowSeconds,
  };
  const schedule = (edited: typeof draft) => {
    const result = draftToUpsert(edited, false);
    return "input" in result ? result.input.schedule : null;
  };
  assert.isFalse("dedupe" in (schedule({ ...draft, title: "Renamed" }) ?? {}));
  assert.deepStrictEqual(schedule({ ...draft, coalesceWindowSeconds: "240" }), {
    type: "webhook",
    signature: null,
    maxDeliveryAgeMinutes: null,
    dedupe: {
      replayKey: saved.replayKey,
      coalesceKey: saved.coalesceKey,
      coalesceWindowSeconds: 240,
    },
  });
  const cleared = schedule({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" });
  assert.deepStrictEqual(cleared?.type === "webhook" ? cleared.dedupe : undefined, {});
});

it("scheduled tasks: untouched legacy filter paths survive other edits but are rejected when sent, as apps/web (#61565)", () => {
  const legacy = [{ id: "f1", path: "body.action.", op: "exists" as const, value: "" }];
  const draft: TaskDraft = {
    ...newTaskDraft(project),
    title: "Triage",
    prompt: "Look at new issues",
    scheduleMode: "webhook",
    savedScheduleType: "webhook",
    filters: legacy,
    savedFilters: legacy,
  };
  const save = (edited: TaskDraft, live?: "webhook" | "interval") =>
    draftToUpsert(edited, false, undefined, false, false, live);
  const renamed = save({ ...draft, title: "Renamed" });
  assert.isTrue("input" in renamed);
  assert.isFalse("input" in renamed && "filters" in renamed.input.schedule);
  assert.isTrue("problems" in save({ ...draft, title: "Renamed" }, "interval"));
  assert.isTrue(
    "problems" in
      save({
        ...draft,
        filters: [...legacy, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
  );
  const cleared = save({ ...draft, filters: [] });
  assert.deepStrictEqual(
    "input" in cleared && cleared.input.schedule.type === "webhook"
      ? cleared.input.schedule.filters
      : null,
    [],
  );
});

it("scheduled tasks: after another client changes the schedule type, a webhook save sends its filters and dedupe whole, as apps/web", () => {
  const draft: TaskDraft = {
    ...newTaskDraft(project),
    title: "Triage",
    prompt: "Look at new issues",
    scheduleMode: "webhook",
    savedScheduleType: "webhook",
  };
  const schedule = (live: "webhook" | "interval" | undefined, opened = draft) => {
    const result = draftToUpsert(opened, false, undefined, false, false, live);
    return "input" in result ? result.input.schedule : null;
  };
  // Still the webhook the form opened on: the server keeps what was left untouched.
  const kept = schedule("webhook");
  assert.isFalse("dedupe" in (kept ?? {}) || "filters" in (kept ?? {}));
  // Now an interval elsewhere: nothing stored is the form's, so the blanks are sent too.
  const changed = schedule("interval");
  assert.deepStrictEqual(changed?.type === "webhook" ? changed.dedupe : undefined, {});
  assert.deepStrictEqual(changed?.type === "webhook" ? changed.filters : undefined, []);
  // Switched to a webhook in this form over a stored interval, the same.
  const switched = schedule("interval", { ...draft, savedScheduleType: "interval" });
  assert.deepStrictEqual(switched?.type === "webhook" ? switched.filters : undefined, []);
});

const savedTask: ScheduledTask = {
  id: ScheduledTaskId.make("task-1"),
  title: "Check in",
  prompt: "How is it going?",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: project.id,
  threadId: null,
  sendMode: "queue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: project.defaultProvider, model: project.defaultModel },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

it("scheduled tasks: renaming a one-time task after a time zone change keeps its run time, as apps/web (#68160)", () => {
  try {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...savedTask, schedule: { type: "once", runAt } });
    vi.stubEnv("TZ", "America/New_York");
    const saved = draftToUpsert({ ...draft, title: "Renamed" }, false);
    assert.deepStrictEqual("input" in saved ? saved.input.schedule : saved, {
      type: "once",
      runAt,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
