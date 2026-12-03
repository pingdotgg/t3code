import {
  BotId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  clearAllInFlightItems,
  clearInFlightItem,
  formatInFlightElapsed,
  restoreClearedInFlightItems,
  selectInFlightSnapshot,
  type InFlightEnvironmentInput,
  type InFlightThreadInput,
} from "./inFlight.ts";

const NOW_MS = Date.parse("2026-01-01T12:00:00.000Z");

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const botId = BotId.make("bot-1");

function utc(iso: string): DateTime.Utc {
  return DateTime.makeUnsafe(iso);
}

function thread(
  overrides: Omit<Partial<InFlightThreadInput>, "id"> & { readonly id: string },
): InFlightThreadInput {
  const { id, ...rest } = overrides;
  return {
    id: ThreadId.make(id),
    projectId,
    title: `Thread ${id}`,
    status: "running",
    updatedAt: utc("2026-01-01T11:50:00.000Z"),
    archivedAt: null,
    deletedAt: null,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    ...rest,
  };
}

function workflowSnapshot(
  runs: WorkflowRunsSnapshot["runs"],
  questions: WorkflowRunsSnapshot["questions"] = [],
): WorkflowRunsSnapshot {
  return { workflows: [], runs, questions };
}

function workflowRun(
  overrides: Partial<WorkflowRunsSnapshot["runs"][number]> & { readonly runId: string },
): WorkflowRunsSnapshot["runs"][number] {
  return {
    workflow: "deploy",
    key: null,
    version: 1,
    title: `Run ${overrides.runId}`,
    status: "running",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt: "2026-01-01T11:30:00.000Z",
    updatedAt: "2026-01-01T11:55:00.000Z",
    endedAt: null,
    ...overrides,
  };
}

function task(
  overrides: Omit<Partial<ScheduledTask>, "id"> & { readonly id: string },
): ScheduledTask {
  const { id, ...rest } = overrides;
  return {
    id: ScheduledTaskId.make(id),
    title: `Task ${id}`,
    prompt: "do things",
    enabled: true,
    schedule: { kind: "interval", every: "1h" } as never,
    projectId,
    threadId: null,
    workspaceStrategy: "worktree" as never,
    modelSelection: {} as never,
    runtimeMode: "autopilot" as never,
    interactionMode: "default" as never,
    createdBy: {} as never,
    creationSource: {} as never,
    createdAt: "2026-01-01T10:00:00.000Z",
    updatedAt: "2026-01-01T11:55:00.000Z",
    nextRunAt: null,
    lastRunAt: "2026-01-01T11:30:00.000Z",
    lastRunStatus: "running",
    lastRunError: null,
    runCount: 3,
    ...rest,
  } as ScheduledTask;
}

function environment(overrides: Partial<InFlightEnvironmentInput>): InFlightEnvironmentInput {
  return {
    environmentId,
    label: "Local",
    projects: [{ id: projectId, title: "Project One" }],
    bots: [{ id: botId, name: "Chief", projectId, threadTag: "bot:bot-1" }],
    ...overrides,
  };
}

function select(env: InFlightEnvironmentInput, cleared?: Readonly<Record<string, string>>) {
  return selectInFlightSnapshot([env], {
    nowMs: NOW_MS,
    ...(cleared === undefined ? {} : { clearedSignatures: cleared }),
  });
}

describe("selectInFlightSnapshot thread classification", () => {
  it("classifies running statuses with reasons", () => {
    const result = select(
      environment({
        threads: [
          thread({ id: "t-preparing", status: "preparing" as never }),
          thread({ id: "t-queued", status: "queued" as never }),
          thread({ id: "t-starting", status: "starting" as never }),
          thread({ id: "t-running", status: "running" }),
        ],
      }),
    );
    const byId = new Map(result.items.map((item) => [item.entityId, item]));
    expect(byId.get("t-preparing")?.reason).toBe("Preparing workspace");
    expect(byId.get("t-queued")?.reason).toBe("Queued");
    expect(byId.get("t-starting")?.reason).toBe("Starting provider");
    expect(byId.get("t-running")?.reason).toBe("Running");
    for (const item of result.items) expect(item.status).toBe("running");
  });

  it("prefers activityRunStatus over the shell status", () => {
    const result = select(
      environment({
        threads: [thread({ id: "t-act", status: "idle", activityRunStatus: "running" })],
      }),
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.status).toBe("running");
  });

  it("classifies needs-you approvals, input, guests, and plans", () => {
    const approval = {
      id: RuntimeRequestId.make("req-1"),
      kind: "approval" as never,
      createdAt: utc("2026-01-01T11:55:00.000Z"),
    };
    const userInput = { ...approval, kind: "user_input" as never };
    const authRefresh = { ...approval, kind: "auth_refresh" as never };
    const result = select(
      environment({
        threads: [
          thread({ id: "t-approval", pendingRuntimeRequest: approval }),
          thread({ id: "t-input", pendingRuntimeRequest: userInput }),
          thread({ id: "t-guest", pendingGuestMessageCount: 2 }),
          thread({ id: "t-plan", hasActionableProposedPlan: true }),
          thread({ id: "t-auth", pendingRuntimeRequest: authRefresh }),
        ],
      }),
    );
    const byId = new Map(result.items.map((item) => [item.entityId, item]));
    expect(byId.get("t-approval")?.reason).toBe("Approval required");
    expect(byId.get("t-input")?.reason).toBe("Waiting for your input");
    expect(byId.get("t-guest")?.reason).toBe("Guest message waiting");
    expect(byId.get("t-plan")?.reason).toBe("Plan waiting for review");
    expect(byId.get("t-auth")?.status).toBe("running");
    expect(byId.get("t-approval")?.status).toBe("needs-you");
  });

  it("classifies waiting threads, with an unknown reason for a bare wait", () => {
    const result = select(
      environment({
        threads: [
          thread({ id: "t-blocked", status: "idle", blockedOnThreadWait: true }),
          thread({
            id: "t-background",
            status: "idle",
            pendingBackgroundTasks: [{ kind: "subagent", awaited: false } as never],
            activityRunStatus: null,
          }),
          thread({ id: "t-bare", status: "waiting" as never }),
        ],
      }),
    );
    const byId = new Map(result.items.map((item) => [item.entityId, item]));
    expect(byId.get("t-blocked")?.reason).toBe("Waiting on another thread");
    expect(byId.get("t-background")?.reason).toBe("Waiting on background work");
    expect(byId.get("t-bare")?.status).toBe("waiting");
    expect(byId.get("t-bare")?.reason).toBeNull();
  });

  it("excludes terminal, archived, and deleted threads", () => {
    const result = select(
      environment({
        threads: [
          thread({ id: "t-idle", status: "idle" }),
          thread({ id: "t-completed", status: "completed" }),
          thread({ id: "t-failed", status: "failed" }),
          thread({ id: "t-archived", archivedAt: utc("2026-01-01T11:00:00.000Z") }),
          thread({ id: "t-deleted", deletedAt: utc("2026-01-01T11:00:00.000Z") }),
        ],
      }),
    );
    expect(result.items).toHaveLength(0);
    expect(result.counts.total).toBe(0);
  });

  it("associates bot tags with bots, falling back to the raw id", () => {
    const result = select(
      environment({
        threads: [
          thread({ id: "t-bot", tags: ["bot:bot-1"] }),
          thread({ id: "t-stray", tags: ["bot:ghost"] }),
          thread({ id: "t-plain" }),
        ],
      }),
    );
    const byId = new Map(result.items.map((item) => [item.entityId, item]));
    expect(byId.get("t-bot")?.botName).toBe("Chief");
    expect(byId.get("t-stray")?.botName).toBe("ghost");
    expect(byId.get("t-plain")?.botId).toBeNull();
  });

  it("computes elapsed from the run start, never from createdAt", () => {
    const result = select(
      environment({
        threads: [
          thread({
            id: "t-timed",
            activityRunStartedAt: utc("2026-01-01T11:30:00.000Z"),
          }),
          thread({ id: "t-untimed" }),
        ],
      }),
    );
    const byId = new Map(result.items.map((item) => [item.entityId, item]));
    expect(byId.get("t-timed")?.elapsedMs).toBe(30 * 60_000);
    expect(byId.get("t-timed")?.startedAt).toBe("2026-01-01T11:30:00.000Z");
    expect(byId.get("t-untimed")?.elapsedMs).toBeNull();
    expect(byId.get("t-untimed")?.startedAt).toBeNull();
  });
});

describe("selectInFlightSnapshot workflow runs", () => {
  it("classifies running, waiting, paused, and questioned runs", () => {
    const result = select(
      environment({
        threads: [],
        workflowSnapshot: workflowSnapshot(
          [
            workflowRun({ runId: "r-run", detail: "building" }),
            workflowRun({ runId: "r-wait", status: "waiting" }),
            workflowRun({ runId: "r-pause", status: "paused", detail: "step failed" }),
            workflowRun({ runId: "r-question", status: "waiting" }),
          ],
          [
            {
              runId: "r-question",
              name: "confirm",
              request: { title: "Deploy to prod?" },
              askedAt: "2026-01-01T11:40:00.000Z",
              thread: null,
            },
          ],
        ),
      }),
    );
    const byId = new Map(result.items.map((item) => [item.entityId, item]));
    expect(byId.get("r-run")?.status).toBe("running");
    expect(byId.get("r-run")?.reason).toBe("building");
    expect(byId.get("r-wait")?.status).toBe("waiting");
    expect(byId.get("r-wait")?.reason).toBeNull();
    expect(byId.get("r-pause")?.status).toBe("needs-you");
    expect(byId.get("r-pause")?.reason).toBe("step failed");
    expect(byId.get("r-question")?.status).toBe("needs-you");
    expect(byId.get("r-question")?.reason).toBe("Deploy to prod?");
  });

  it("excludes ended and terminal runs", () => {
    const result = select(
      environment({
        threads: [],
        workflowSnapshot: workflowSnapshot([
          workflowRun({
            runId: "r-done",
            status: "completed",
            endedAt: "2026-01-01T11:58:00.000Z",
          }),
          workflowRun({ runId: "r-stopped", status: "stopped" }),
          workflowRun({ runId: "r-cancelled", status: "cancelled" }),
          workflowRun({ runId: "r-skipped", status: "skipped" }),
        ]),
      }),
    );
    expect(result.items).toHaveLength(0);
  });
});

describe("selectInFlightSnapshot scheduled tasks", () => {
  it("includes running tasks with an unknown reason", () => {
    const result = select(
      environment({ threads: [], scheduledTasks: [task({ id: "task-1", botId })] }),
    );
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item?.kind).toBe("scheduled-task");
    expect(item?.status).toBe("running");
    expect(item?.reason).toBeNull();
    expect(item?.botName).toBe("Chief");
    expect(item?.startedAt).toBe("2026-01-01T11:30:00.000Z");
  });

  it("excludes non-running tasks", () => {
    const result = select(
      environment({
        threads: [],
        scheduledTasks: [
          task({ id: "task-ok", lastRunStatus: "succeeded" }),
          task({ id: "task-err", lastRunStatus: "failed" }),
          task({ id: "task-never", lastRunStatus: "never" }),
        ],
      }),
    );
    expect(result.items).toHaveLength(0);
  });
});

describe("selectInFlightSnapshot deduplication", () => {
  it("merges a workflow agent-step thread into its run and promotes it to needs-you", () => {
    const approval = {
      id: RuntimeRequestId.make("req-9"),
      kind: "approval" as never,
      createdAt: utc("2026-01-01T11:55:00.000Z"),
    };
    const result = select(
      environment({
        threads: [
          thread({
            id: "t-step",
            pendingRuntimeRequest: approval,
            workflowRun: {
              environmentId,
              runId: "r-1" as never,
              workflow: "deploy" as never,
              step: "ship" as never,
            },
          }),
        ],
        workflowSnapshot: workflowSnapshot([workflowRun({ runId: "r-1" })]),
      }),
    );
    expect(result.items).toHaveLength(1);
    const item = result.items[0];
    expect(item?.kind).toBe("workflow");
    expect(item?.threadId).toBe(ThreadId.make("t-step"));
    expect(item?.status).toBe("needs-you");
    expect(item?.reason).toBe("Approval required");
    expect(item?.projectId).toBe(projectId);
  });

  it("suppresses a scheduled task bound to an already active thread", () => {
    const result = select(
      environment({
        threads: [thread({ id: "t-bound" })],
        scheduledTasks: [task({ id: "task-bound", threadId: ThreadId.make("t-bound") })],
      }),
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.kind).toBe("thread");
    expect(result.items[0]?.scheduledTaskId).toBe(ScheduledTaskId.make("task-bound"));
  });

  it("keeps the first of exact duplicate inputs", () => {
    const result = select(
      environment({
        threads: [
          thread({ id: "t-dup", title: "first" }),
          thread({ id: "t-dup", title: "second" }),
        ],
      }),
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe("first");
  });
});

describe("selectInFlightSnapshot grouping and ordering", () => {
  it("groups by environment, project, and bot with needs-you first", () => {
    const result = select(
      environment({
        threads: [
          thread({ id: "t-plain-wait", status: "waiting" as never, tags: ["bot:bot-1"] }),
          thread({
            id: "t-bot-urgent",
            tags: ["bot:bot-1"],
            hasActionableProposedPlan: true,
          }),
          thread({ id: "t-nobot" }),
          thread({ id: "t-other-project", projectId: ProjectId.make("project-2") }),
        ],
      }),
    );
    expect(result.groups).toHaveLength(1);
    const group = result.groups[0];
    expect(group?.count).toBe(4);
    const projectOne = group?.projects.find((project) => project.projectId === projectId);
    expect(projectOne?.count).toBe(3);
    const botGroup = projectOne?.bots.find((bot) => bot.botId === botId);
    expect(botGroup?.items[0]?.entityId).toBe("t-bot-urgent");
    const noBot = projectOne?.bots.find((bot) => bot.botId === null);
    expect(noBot).toBeDefined();
    const bots = projectOne?.bots ?? [];
    expect(bots[bots.length - 1]?.botId).toBeNull();
    const unknownProject = group?.projects.find(
      (project) => project.projectId === ProjectId.make("project-2"),
    );
    expect(unknownProject?.projectTitle).toBeNull();
  });

  it("returns an empty snapshot for empty input", () => {
    const result = selectInFlightSnapshot([], { nowMs: NOW_MS });
    expect(result.items).toHaveLength(0);
    expect(result.groups).toHaveLength(0);
    expect(result.counts).toEqual({ total: 0, needsYou: 0, running: 0, waiting: 0, cleared: 0 });
  });
});

describe("cleared items", () => {
  it("hides cleared items and resurfaces them when the signature changes", () => {
    const env = environment({ threads: [thread({ id: "t-clear" })] });
    const first = select(env);
    expect(first.items).toHaveLength(1);
    const item = first.items[0];
    if (item === undefined) throw new Error("missing item");

    let cleared = clearInFlightItem({}, item);
    const hidden = select(env, cleared);
    expect(hidden.items).toHaveLength(0);
    expect(hidden.clearedItems).toHaveLength(1);
    expect(hidden.counts.cleared).toBe(1);

    const changed = select(
      environment({
        threads: [thread({ id: "t-clear", updatedAt: utc("2026-01-01T11:59:00.000Z") })],
      }),
      cleared,
    );
    expect(changed.items).toHaveLength(1);
    expect(changed.clearedItems).toHaveLength(0);

    cleared = clearAllInFlightItems({}, changed.items);
    expect(select(env, cleared).counts.cleared).toBe(0);
    cleared = restoreClearedInFlightItems();
    expect(select(env, cleared).items.length).toBeGreaterThan(0);
  });
});

describe("formatInFlightElapsed", () => {
  it("formats durations compactly", () => {
    expect(formatInFlightElapsed(20_000)).toBe("<1m");
    expect(formatInFlightElapsed(12 * 60_000)).toBe("12m");
    expect(formatInFlightElapsed((2 * 60 + 5) * 60_000)).toBe("2h 5m");
    expect(formatInFlightElapsed(2 * 24 * 60 * 60_000)).toBe("2d");
  });

  it("reads missing or negative input as unknown", () => {
    expect(formatInFlightElapsed(null)).toBe("Unknown");
    expect(formatInFlightElapsed(-5)).toBe("Unknown");
  });
});
