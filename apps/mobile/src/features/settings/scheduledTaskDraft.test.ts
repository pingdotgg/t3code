import { describe, expect, it } from "vite-plus/test";
import {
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
  DEFAULT_SCHEDULE,
  scheduleDraftForTask,
  scheduleFromDraft,
} from "./scheduledTaskDraft";

describe("scheduleDraftForTask", () => {
  it("opens legacy sub-minute schedules at the writable minimum", () => {
    const draft = scheduleDraftForTask({ schedule: { type: "interval", everyMs: 30_000 } });
    expect(draft.intervalMinutes).toBe("1");
    expect(scheduleFromDraft(draft)).toEqual({ type: "interval", everyMs: 60_000 });
  });

  it("round-trips dedupe settings and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 3600,
    };
    const draft = scheduleDraftForTask({ schedule: { type: "webhook", signature: null, dedupe } });
    expect(scheduleFromDraft(draft, true)).toMatchObject({ dedupe });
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
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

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

  it("keeps untouched legacy filter paths when editing other fields, but rejects submitting them", () => {
    const draft = scheduleDraftForTask({
      schedule: {
        type: "webhook",
        signature: null,
        filters: [{ path: "body.action.", op: "exists" }],
      },
    });
    expect(scheduleFromDraft(draft)).not.toHaveProperty("filters");
    expect(scheduleFromDraft(draft, true)).toBeNull();
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [...draft.filters, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
    ).toBeNull();
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
  });
});

describe("scheduleFromDraft", () => {
  it("rejects an empty day selection rather than silently scheduling every day", () => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, weekdays: [] })).toBeNull();
  });

  it.each([
    ["1.5", 90_000],
    ["2,5", 150_000],
    [" 2,5 ", 150_000],
    [String(60_001 / 60_000), 60_001],
  ])("preserves a valid %s minute interval when saving", (intervalMinutes, everyMs) => {
    expect(scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes })).toEqual({
      type: "interval",
      everyMs,
    });
  });

  it.each(["0,5", "2,5,0", "Infinity", "150119987580", ""])(
    "rejects invalid interval minutes: %s",
    (intervalMinutes) => {
      expect(
        scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "interval", intervalMinutes }),
      ).toBeNull();
    },
  );
});

it("rejects dedupe keys without valid request placeholders", () => {
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", replayKey: "literal" }),
  ).toBeNull();
  expect(
    scheduleFromDraft({ ...DEFAULT_SCHEDULE, mode: "webhook", coalesceKey: "{{body.bad" }),
  ).toBeNull();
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

  it("leaves the base automatic for new tasks and tasks without a worktree", () => {
    expect(createDraft(ProjectId.make("project"), null).baseRef).toBe("");
    expect(editDraft(rootTask).baseRef).toBe("");
    expect(
      editDraft({ ...rootTask, workspaceStrategy: { type: "worktree", baseRef: "release" } })
        .baseRef,
    ).toBe("release");
  });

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
