import { describe, expect, it } from "@effect/vitest";
import {
  BotId,
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type WorkflowRun,
  type WorkflowRunsSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  dismissExceptionItem,
  restoreDismissedExceptions,
  selectBotExceptionsInbox,
  type BotExceptionsInboxInput,
} from "./botExceptionsInbox.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const ENV = EnvironmentId.make("env-test");
const PROJECT = ProjectId.make("project-1");
const BOT = BotId.make("bot-1");
const THREAD = ThreadId.make("thread-1");

const NOW = DateTime.makeUnsafe("2026-06-20T12:00:00.000Z");

const botThread = (patch: Partial<OrchestrationV2ThreadShell>): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: THREAD,
  projectId: PROJECT,
  tags: ["bot:bot-1"],
  ...patch,
});

const bots = [{ id: BOT, name: "Triage bot", threadTag: "bot:bot-1" }] as const;
const projects = [{ id: PROJECT, title: "Inbox project" }] as const;

const input = (patch: Partial<BotExceptionsInboxInput>): BotExceptionsInboxInput => ({
  environmentId: ENV,
  shells: [],
  bots: [...bots],
  tasks: [],
  projects: [...projects],
  workflowSnapshot: null,
  ...patch,
});

const run = (patch: Partial<WorkflowRun>): WorkflowRun => ({
  runId: "run-1",
  workflow: "triage",
  key: null,
  version: 1,
  title: "Triage run",
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-06-20T10:00:00.000Z",
  updatedAt: "2026-06-20T11:00:00.000Z",
  endedAt: null,
  ...patch,
});

const snapshot = (patch: Partial<WorkflowRunsSnapshot>): WorkflowRunsSnapshot => ({
  workflows: [],
  runs: [],
  questions: [],
  ...patch,
});

describe("selectBotExceptionsInbox", () => {
  it("ignores non-bot threads and quiet idle bot threads", () => {
    const result = selectBotExceptionsInbox(
      input({
        shells: [botThread({ tags: [] }), botThread({ id: ThreadId.make("thread-quiet") })],
      }),
    );
    expect(result.items).toHaveLength(0);
    expect(result.counts.total).toBe(0);
  });

  it("classifies a pending approval as waiting_on_person without a fake reply action", () => {
    const result = selectBotExceptionsInbox(
      input({
        shells: [
          botThread({
            activeRunId: null,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "user_input",
              createdAt: NOW,
            },
          }),
        ],
      }),
    );
    expect(result.items).toHaveLength(1);
    const item = result.items[0]!;
    expect(item.category).toBe("waiting_on_person");
    // A pending runtime request can only be answered in the thread itself.
    expect(item.actions.canReply).toBe(false);
    expect(item.botId).toBe(BOT);
    expect(item.botName).toBe("Triage bot");
    expect(item.projectTitle).toBe("Inbox project");
  });

  it("ignores auth_refresh requests but counts proposed plans and guest messages", () => {
    const authOnly = selectBotExceptionsInbox(
      input({
        shells: [
          botThread({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "auth_refresh",
              createdAt: NOW,
            },
          }),
        ],
      }),
    );
    expect(authOnly.items).toHaveLength(0);

    const plan = selectBotExceptionsInbox(
      input({ shells: [botThread({ hasActionableProposedPlan: true })] }),
    );
    expect(plan.items[0]?.category).toBe("waiting_on_person");

    const guest = selectBotExceptionsInbox(
      input({ shells: [botThread({ pendingGuestMessageCount: 2 })] }),
    );
    expect(guest.items[0]?.category).toBe("waiting_on_person");
  });

  it("classifies failed threads and delivery threads", () => {
    const failed = selectBotExceptionsInbox(
      input({ shells: [botThread({ status: "failed", lastError: "boom" })] }),
    );
    expect(failed.items[0]?.category).toBe("failed");
    expect(failed.items[0]?.detail).toBe("boom");

    const delivery = selectBotExceptionsInbox(
      input({
        shells: [
          botThread({
            activeRunId: null,
            linkedPullRequest: {
              number: 3,
              url: "https://example.invalid/pr/3",
              title: "PR",
              state: "open",
            } as never,
          }),
        ],
      }),
    );
    expect(delivery.items[0]?.category).toBe("important_delivery");
    expect(delivery.items[0]?.actions.canStop).toBe(false);
  });

  it("classifies workflow questions, paused, stopped and delivered runs", () => {
    const result = selectBotExceptionsInbox(
      input({
        workflowSnapshot: snapshot({
          runs: [
            run({ runId: "run-q", status: "running" }),
            run({ runId: "run-p", status: "paused" }),
            run({ runId: "run-s", status: "stopped", endedAt: "2026-06-20T11:30:00.000Z" }),
            run({
              runId: "run-c",
              status: "completed",
              result: { pr: "https://example.invalid/1" },
              endedAt: "2026-06-20T11:45:00.000Z",
            }),
          ],
          questions: [
            {
              runId: "run-q",
              name: "proceed",
              request: { title: "Proceed?", choices: ["Yes", "No"] },
              askedAt: "2026-06-20T11:20:00.000Z",
              thread: null,
            },
          ],
        }),
      }),
    );
    const byRun = new Map(result.items.map((item) => [item.workflowRunId, item] as const));
    const question = byRun.get("run-q");
    expect(question?.category).toBe("waiting_on_person");
    expect(question?.actions.canReply).toBe(true);
    expect(question?.workflowQuestionName).toBe("proceed");
    expect(question?.workflowQuestionChoices).toEqual(["Yes", "No"]);
    expect(byRun.get("run-p")?.actions).toEqual({
      canReply: false,
      canResume: true,
      canStop: true,
    });
    expect(byRun.get("run-s")?.category).toBe("failed");
    expect(byRun.get("run-c")?.category).toBe("important_delivery");
  });

  it("ignores skipped and nothing-new workflow completions", () => {
    const result = selectBotExceptionsInbox(
      input({
        workflowSnapshot: snapshot({
          runs: [
            run({ runId: "run-n1", status: "completed", result: { outcome: "nothing_new" } }),
            run({ runId: "run-n2", status: "completed", result: { nothingNew: true } }),
            run({ runId: "run-n3", status: "skipped" }),
          ],
        }),
      }),
    );
    expect(result.items).toHaveLength(0);
  });

  it("classifies failed bot scheduled tasks and dedupes against the failed thread", () => {
    const task = {
      id: ScheduledTaskId.make("task-1"),
      title: "Nightly triage",
      botId: BOT,
      threadId: null,
      lastRunStatus: "failed" as const,
      lastRunError: "provider exploded",
      lastRunAt: "2026-06-20T12:00:00.000Z",
      lastRunThreadId: null,
    };
    const result = selectBotExceptionsInbox(input({ tasks: [task] }));
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.actions.canResume).toBe(true);
    expect(result.items[0]?.sourceKind).toBe("scheduled_task");

    const withThread = selectBotExceptionsInbox(
      input({
        tasks: [{ ...task, threadId: THREAD }],
        shells: [botThread({ status: "failed", lastError: "provider exploded" })],
      }),
    );
    expect(withThread.items).toHaveLength(1);
    expect(withThread.items[0]?.sourceKind).toBe("bot_thread");

    // new_thread tasks bind no threadId by design; the dedupe must follow the
    // thread the failing run actually dispatched to.
    const newThreadTask = selectBotExceptionsInbox(
      input({
        tasks: [{ ...task, lastRunThreadId: THREAD }],
        shells: [botThread({ status: "failed", lastError: "provider exploded" })],
      }),
    );
    expect(newThreadTask.items).toHaveLength(1);
    expect(newThreadTask.items[0]?.sourceKind).toBe("bot_thread");
  });

  it("keeps a dismissed waiting item hidden when only the thread updates", () => {
    const waitingShell = botThread({
      id: ThreadId.make("thread-wait"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-1"),
        kind: "user_input",
        createdAt: NOW,
      },
    });
    const before = selectBotExceptionsInbox(input({ shells: [waitingShell] }));
    const dismissed = dismissExceptionItem(restoreDismissedExceptions(), before.items[0]!);

    const moved = selectBotExceptionsInbox(
      input({
        shells: [
          {
            ...waitingShell,
            updatedAt: "2026-06-20T12:00:00.000Z" as never,
            pendingGuestMessageCount: 0,
          },
        ],
        dismissedSignatures: dismissed,
      }),
    );
    // Same pending request, same exception — the update must not resurrect it.
    expect(moved.counts.total).toBe(0);
    expect(moved.dismissedCount).toBe(1);

    const newRequest = selectBotExceptionsInbox(
      input({
        shells: [
          botThread({
            id: ThreadId.make("thread-wait"),
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-2"),
              kind: "user_input",
              createdAt: NOW,
            },
          }),
        ],
        dismissedSignatures: dismissed,
      }),
    );
    expect(newRequest.counts.total).toBe(1);
  });

  it("resurfaces a dismissed failed task when a newer run fails", () => {
    const task = {
      id: ScheduledTaskId.make("task-1"),
      title: "Nightly triage",
      botId: BOT,
      threadId: null,
      lastRunStatus: "failed" as const,
      lastRunError: "provider exploded",
      lastRunAt: "2026-06-20T12:00:00.000Z",
      lastRunThreadId: null,
    };
    const before = selectBotExceptionsInbox(input({ tasks: [task] }));
    const dismissed = dismissExceptionItem(restoreDismissedExceptions(), before.items[0]!);

    const same = selectBotExceptionsInbox(input({ tasks: [task], dismissedSignatures: dismissed }));
    expect(same.counts.total).toBe(0);

    const rerun = selectBotExceptionsInbox(
      input({
        tasks: [{ ...task, lastRunAt: "2026-06-21T04:00:00.000Z" }],
        dismissedSignatures: dismissed,
      }),
    );
    expect(rerun.counts.total).toBe(1);
  });

  it("groups by project then bot and orders waiting before failed before delivery", () => {
    const result = selectBotExceptionsInbox(
      input({
        shells: [
          botThread({
            id: ThreadId.make("thread-delivery"),
            linkedPullRequest: {
              number: 3,
              url: "https://example.invalid/pr/3",
              title: "PR",
              state: "open",
            } as never,
          }),
          botThread({ id: ThreadId.make("thread-fail"), status: "failed", lastError: "x" }),
          botThread({ id: ThreadId.make("thread-wait"), hasActionableProposedPlan: true }),
        ],
      }),
    );
    expect(result.items.map((item) => item.category)).toEqual([
      "waiting_on_person",
      "failed",
      "important_delivery",
    ]);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.projectTitle).toBe("Inbox project");
    expect(result.groups[0]?.bots[0]?.botName).toBe("Triage bot");
    expect(result.groups[0]?.count).toBe(3);
  });

  it("filters by category and hides dismissed items until their signature moves", () => {
    const shells = [
      botThread({ id: ThreadId.make("thread-wait"), hasActionableProposedPlan: true }),
      botThread({ id: ThreadId.make("thread-fail"), status: "failed", lastError: "x" }),
    ];
    const all = selectBotExceptionsInbox(input({ shells }));
    expect(all.counts.total).toBe(2);
    expect(all.counts.waitingOnPerson).toBe(1);
    expect(all.counts.failed).toBe(1);

    const onlyFailed = selectBotExceptionsInbox(input({ shells, categoryFilter: "failed" }));
    expect(onlyFailed.items).toHaveLength(1);
    expect(onlyFailed.items[0]?.category).toBe("failed");

    let dismissed = restoreDismissedExceptions();
    dismissed = dismissExceptionItem(
      dismissed,
      all.items.find((i) => i.category === "failed")!,
    );
    const after = selectBotExceptionsInbox(input({ shells, dismissedSignatures: dismissed }));
    expect(after.counts.total).toBe(1);
    expect(after.dismissedCount).toBe(1);
    expect(after.items[0]?.category).toBe("waiting_on_person");

    // A changed failure is a new exception: it resurfaces instead of staying hidden.
    const moved = selectBotExceptionsInbox(
      input({
        shells: [
          shells[0]!,
          botThread({ id: ThreadId.make("thread-fail"), status: "failed", lastError: "different" }),
        ],
        dismissedSignatures: dismissed,
      }),
    );
    expect(moved.counts.total).toBe(2);
    expect(moved.dismissedCount).toBe(0);
  });
});
