import {
  MessageId,
  PlanId,
  RuntimeRequestId,
  NodeId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { summarizeToolGroup } from "@t3tools/client-runtime/work-log/presentation";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadFeed,
  workEntryRowLabel,
  threadFeedCompactionLabels,
  createThreadFeedCache,
  deriveThreadFeedPresentation,
  formatDelegatedTaskModelSummary,
  intentHeadline,
  messageFoldRunId,
  runningPlanStep,
  threadFeedEntryMatchesSource,
  type ThreadFeedCache,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "./threadActivity";
import { m } from "../i18n/messages";

const threadId = ThreadId.make("thread-1");
const sourceThreadId = ThreadId.make("thread-source");
const runId = RunId.make("run-1");

it.each(["info", "warning", "error", undefined] as const)(
  "renders %s system notice severity",
  (level) => {
    const item = {
      ...base("notice", "2026-08-29T00:00:00.000Z", 1),
      type: "system_notice" as const,
      message: "Extension notice",
      ...(level === undefined ? {} : { level }),
    };
    const activity = buildThreadFeed([projected(item, 0)]).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0];
    expect(activity?.icon).toBe(level === "info" ? "zap" : "warning");
    expect(activity?.summary).toBe(item.message);
  },
);

it("hides MCP sign-in notices from any provider but keeps other system notices", () => {
  const signIn = (id: string, ordinal: number, server: string) => ({
    ...base(id, "2026-08-29T00:00:00.000Z", ordinal),
    type: "system_notice" as const,
    message: `${server} needs a sign-in`,
    mcpSignIn: { server },
  });
  const ordinary = {
    ...base("ordinary", "2026-08-29T00:00:00.000Z", 3),
    type: "system_notice" as const,
    message: "Extension notice",
  };
  const rows = [
    projected(signIn("claude-sign-in", 1, "linear"), 0),
    projected(signIn("codex-sign-in", 2, "github"), 1),
    projected(ordinary, 2),
  ];
  const summaries = buildThreadFeed(rows).flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities.map((activity) => activity.summary) : [],
  );
  expect(summaries).toEqual(["Extension notice"]);
  expect(buildThreadFeed(rows.slice(0, 2))).toEqual([]);
});

it("hides Codex MCP startup failures while retaining other notices", () => {
  const startup = {
    ...base("startup", "2026-08-29T00:00:00.000Z", 1),
    nativeItemRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: "mcp-startup-failed:turn:unreal-mcp",
      strength: "weak" as const,
    },
    type: "system_notice" as const,
    message: "MCP client failed to start",
  };
  const ordinary = {
    ...base("ordinary", "2026-08-29T00:00:00.000Z", 2),
    nativeItemRef: {
      driver: ProviderDriverKind.make("codex"),
      nativeId: "other",
      strength: "weak" as const,
    },
    type: "system_notice" as const,
    message: "Other failure",
  };
  const rows = [projected(startup, 0), projected(ordinary, 1)];
  const summaries = buildThreadFeed(rows).flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities.map((activity) => activity.summary) : [],
  );
  expect(summaries).toEqual(["Other failure"]);
});

it("shows a captured MCP app for a failed deferred write", () => {
  const mcpApp = {
    attachmentId: "deferred-app-html",
    server: "github",
    tool: "create_pull_request",
    resourceUri: "ui://github-mcp-server/pr-create",
  };
  const item: OrchestrationV2TurnItem = {
    ...base("deferred-app", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "github.create_pull_request",
    status: "failed",
    input: {},
    output: { t3McpApp: mcpApp, result: { content: [], isError: true } },
  };
  expect(buildThreadFeed([projected(item, 0)])).toMatchObject([
    { type: "activity-group" },
    { type: "mcp-app", app: mcpApp },
  ]);
});

it("keeps an MCP app call's tool activity beside its app card", () => {
  const mcpApp = {
    attachmentId: "repro-app-html",
    server: "repro",
    tool: "aggregate_rum_events",
    resourceUri: "ui://repro/dataviz",
  };
  const item: OrchestrationV2TurnItem = {
    ...base("repro-app", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "repro.aggregate_rum_events",
    input: { query: "@type:view" },
    output: {
      t3McpApp: mcpApp,
      result: { content: [{ type: "text", text: "Notice\nview\tcount\n/home\t42" }] },
    },
  };
  const feed = buildThreadFeed([projected(item, 0)]);
  expect(feed).toContainEqual(expect.objectContaining({ type: "mcp-app", app: mcpApp }));
  const activities = feed.flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  );
  expect(activities).toHaveLength(1);
  expect(activities[0]?.getFullDetail()).toContain("@type:view");
});

it("keeps historical plan detail accessible from its paged turn item", () => {
  const item = {
    ...base("historical-plan", "2026-08-29T00:00:00.000Z", 1),
    type: "proposed_plan",
    planId: "plan-historical",
    markdown: "Full historical plan text",
    streaming: false,
  } as OrchestrationV2TurnItem;

  const entries = buildThreadFeed([projected(item, 0)]);
  const activity = entries.flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  )[0];
  expect(activity?.detail).toBe("Full historical plan text");
  expect(activity?.getFullDetail()).toBe("Full historical plan text");
  expect(activity?.getCopyText()).toBe("Full historical plan text\n");
  expect(activity?.prominent).toBe(true);
  const presented = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(), 0),
      projected(command(), 1),
      projected(item, 2),
      projected(assistantMessage(), 3),
    ]),
    null,
    new Set(),
  );
  expect(presented.map((entry) => entry.type)).toEqual([
    "message",
    "run-fold",
    "activity-group",
    "message",
  ]);
  expect(presented[2]).toMatchObject({ activities: [{ projectedItem: { item } }] });
  expect(presented.findIndex((entry) => threadFeedEntryMatchesSource(entry, item.id))).toBe(2);
  expect(presented.some((entry) => threadFeedEntryMatchesSource(entry, "missing-plan"))).toBe(
    false,
  );
  expect(messageFoldRunId(entries, item.id, presented)).toBe(runId);
});

it("shows a compact command as one mobile divider before, during, and after compaction", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const prompt = projected({ ...userMessage(), text: "/compact", idleCompaction: "onReturn" }, 0);
  const latestRun = { runId, status: "running" as const, startedAt, completedAt: null };
  const present = (items: OrchestrationV2ProjectedTurnItem[]) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items),
      latestRun,
      new Set(),
      new Set(),
      startedAt,
    );

  const waiting = present([prompt]);
  expect(waiting.map((entry) => entry.type)).toEqual(["message"]);
  expect(waiting[0]?.type === "message" ? waiting[0].message.idleCompaction : null).toBe(
    "onReturn",
  );
  for (const status of ["running", "completed", "failed"] as const) {
    const compaction = projected(
      {
        ...base("compaction", "2026-06-20T00:00:02.000Z", 1),
        type: "compaction",
        driver: ProviderDriverKind.make("claude"),
        status,
        beforeTokenCount: 100_000,
        ...(status === "completed" ? { afterTokenCount: 20_000 } : {}),
        ...(status === "failed" ? { summary: "Not enough messages to compact." } : {}),
      },
      1,
    );
    const rows = present([prompt, compaction]);
    expect(rows.map((entry) => entry.type)).toEqual(["activity-group"]);
    expect(
      rows[0]?.type === "activity-group" ? rows[0].activities[0]?.projectedItem.item : null,
    ).toMatchObject({ type: "compaction", status });
  }
});

it("shows a skipped compaction as one stopped row, without a separate interrupted row", () => {
  const prompt = projected({ ...userMessage(), text: "/compact", idleCompaction: "onReturn" }, 0);
  const compaction = projected(
    {
      ...base("compaction", "2026-06-20T00:00:02.000Z", 1),
      type: "compaction",
      driver: ProviderDriverKind.make("claude"),
      status: "interrupted",
    },
    1,
  );
  const interrupted = projected(
    {
      ...base("interrupt-result", "2026-06-20T00:00:03.000Z", 2),
      type: "run_interrupt_result",
      status: "interrupted",
      message: "Skipped compaction to send a queued message",
    },
    2,
  );
  const rows = deriveThreadFeedPresentation(
    buildThreadFeed([prompt, compaction, interrupted]),
    {
      runId,
      status: "interrupted",
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:03.000Z",
    },
    new Set(),
  );

  expect(rows.map((entry) => entry.type)).toEqual(["activity-group"]);
  expect(
    rows[0]?.type === "activity-group"
      ? rows[0].activities.map((a) => a.projectedItem.item.type)
      : null,
  ).toEqual(["compaction"]);
});

it("keeps the interrupted row for a compaction stopped before its provider started", () => {
  const rows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected({ ...userMessage(), text: "/compact" }, 0),
      projected(
        {
          ...base("interrupt-result", "2026-06-20T00:00:03.000Z", 1),
          type: "run_interrupt_result",
          status: "interrupted",
          message: "Run interrupted before provider start",
        },
        1,
      ),
    ]),
    {
      runId,
      status: "interrupted",
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:03.000Z",
    },
    new Set(),
  );

  expect(
    rows.flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.map((activity) => activity.projectedItem.item.type)
        : [],
    ),
  ).toContain("run_interrupt_result");
});

it("folds a stopped run once a newer run has finished after it", () => {
  const nextRunId = RunId.make("run-2");
  const next = (item: OrchestrationV2TurnItem) => ({ ...item, runId: nextRunId });
  const latestRun = {
    runId: nextRunId,
    status: "completed" as const,
    startedAt: "2026-06-20T00:00:10.000Z",
    completedAt: "2026-06-20T00:00:13.000Z",
  };
  const rows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(), 0),
      projected(command(), 1),
      projected(
        {
          ...base("interrupt-result", "2026-06-20T00:00:04.000Z", 2),
          type: "run_interrupt_result",
          status: "interrupted",
          message: "Stopped by user",
        },
        2,
      ),
      projected(
        next({
          ...userMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("item-user-2"),
          messageId: MessageId.make("message-user-2"),
        }),
        3,
      ),
      projected(
        next({ ...command("2026-06-20T00:00:12.000Z"), id: TurnItemId.make("item-command-2") }),
        4,
      ),
      projected(
        next({
          ...assistantMessage("2026-06-20T00:00:13.000Z"),
          id: TurnItemId.make("item-assistant-2"),
          messageId: MessageId.make("message-assistant-2"),
        }),
        5,
      ),
    ]),
    latestRun,
    new Set(),
  );

  expect(rows.find((entry) => entry.id === "run-fold:run-1")).toMatchObject({
    type: "run-fold",
    label: "You stopped after 1s",
  });
  // The fold times the work up to its last tool call; the reply after it is not work.
  expect(rows.find((entry) => entry.id === "run-fold:run-2")).toMatchObject({
    label: "Worked for 2s",
  });
});

it.each(["/compact", "Continue"])(
  "keeps a completed compaction divider visible while other settled work folds for %s",
  (promptText) => {
    const rows = deriveThreadFeedPresentation(
      buildThreadFeed([
        projected({ ...userMessage(), text: promptText }, 0),
        projected(command(), 1),
        projected(
          {
            ...base("compaction", "2026-06-20T00:00:03.000Z", 2),
            type: "compaction",
            driver: ProviderDriverKind.make("claude"),
            status: "completed",
            beforeTokenCount: 100_000,
            afterTokenCount: 20_000,
          },
          2,
        ),
      ]),
      {
        runId,
        status: "completed",
        startedAt: "2026-06-20T00:00:01.000Z",
        completedAt: "2026-06-20T00:00:03.000Z",
      },
      new Set(),
    );
    expect(rows.filter((entry) => entry.type === "run-fold")).toHaveLength(1);
    const activities = rows.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem.item)).toMatchObject([
      {
        type: "compaction",
        status: "completed",
        beforeTokenCount: 100_000,
        afterTokenCount: 20_000,
      },
    ]);
    if (promptText === "/compact") {
      expect(rows.some((entry) => entry.type === "message")).toBe(false);
    }
  },
);

it("keeps only the latest compaction divider visible when a turn that compacted twice folds", () => {
  const compaction = (id: string, ordinal: number, beforeTokenCount: number) => ({
    ...base(id, "2026-06-20T00:00:03.000Z", ordinal),
    type: "compaction" as const,
    driver: ProviderDriverKind.make("claude"),
    status: "completed" as const,
    beforeTokenCount,
    afterTokenCount: 20_000,
  });
  const feed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(compaction("first-compaction", 1, 100_000), 1),
    projected(command(), 2),
    projected(compaction("second-compaction", 3, 90_000), 3),
  ]);
  const latestRun = {
    runId,
    status: "completed" as const,
    startedAt: "2026-06-20T00:00:01.000Z",
    completedAt: "2026-06-20T00:00:03.000Z",
  };
  const compactionsIn = (rows: ReadonlyArray<ThreadFeedEntry>) =>
    rows.flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.flatMap(({ projectedItem: { item } }) =>
            item.type === "compaction" ? [item.beforeTokenCount] : [],
          )
        : [],
    );
  const collapsed = deriveThreadFeedPresentation(feed, latestRun, new Set());
  expect(collapsed.filter((entry) => entry.type === "run-fold")).toHaveLength(1);
  expect(compactionsIn(collapsed)).toEqual([90_000]);
  expect(compactionsIn(deriveThreadFeedPresentation(feed, latestRun, new Set([runId])))).toEqual([
    100_000, 90_000,
  ]);
});

it("binds a persisted resume answer only to the next compaction in its run", () => {
  const requestId = RuntimeRequestId.make("resume-compaction");
  const question = projected(
    {
      ...base("resume-question", "2026-06-20T00:00:02.000Z", 1),
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: {
        requestId,
        questionTextById: {
          resume:
            "This session is 2h 10m old and uses 200,000 tokens. Compact it before continuing?",
        },
        answers: { resume: "Compact and continue" },
        attachmentsByQuestionId: {},
      },
    },
    1,
  );
  const compaction = (id: string, position: number, status: "running" | "completed") =>
    projected(
      {
        ...base(id, `2026-06-20T00:00:0${position + 1}.000Z`, position),
        type: "compaction",
        driver: ProviderDriverKind.make("claude"),
        status,
        beforeTokenCount: 200_000,
      },
      position,
    );
  for (const status of ["running", "completed"] as const) {
    // Rebuild from persisted items, without a live question or prior feed cache.
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      question,
      compaction("resume-compact", 2, "completed"),
      compaction("auto-compact", 3, status),
    ]);
    const labels = threadFeedCompactionLabels(feed);
    const compactRows = feed.filter(
      (entry) =>
        entry.type === "activity-group" &&
        entry.activities[0]?.projectedItem.item.type === "compaction",
    );
    expect(compactRows).toHaveLength(2);
    expect(labels.get(compactRows[0]!.id)).toEqual({
      title: "Context compacted after 2h 10m idle",
      compacting: "Compacting…",
    });
    expect(labels.get(compactRows[1]!.id)).toBeUndefined();
  }
});

function base(id: string, updatedAt: string, ordinal: number) {
  const timestamp = DateTime.makeUnsafe(updatedAt);
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
  };
}

function projected(
  item: OrchestrationV2TurnItem,
  position: number,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
): OrchestrationV2ProjectedTurnItem {
  return {
    position,
    visibility,
    sourceThreadId: visibility === "local" ? threadId : sourceThreadId,
    sourceItemId: item.id,
    item,
  };
}

function userMessage(updatedAt = "2026-06-20T00:00:01.000Z") {
  return {
    ...base("item-user", updatedAt, 0),
    type: "user_message" as const,
    messageId: MessageId.make("message-user"),
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    inputIntent: "turn_start" as const,
    text: "Run checks",
    attachments: [],
  };
}

function command(updatedAt = "2026-06-20T00:00:02.000Z") {
  return {
    ...base("item-command", updatedAt, 1),
    type: "command_execution" as const,
    input: "vp check",
    output: "ok",
    exitCode: 0,
  };
}

function assistantMessage(updatedAt = "2026-06-20T00:00:03.000Z") {
  return {
    ...base("item-assistant", updatedAt, 2),
    type: "assistant_message" as const,
    messageId: MessageId.make("message-assistant"),
    text: "Done",
    streaming: false,
  };
}

describe("buildThreadFeed", () => {
  it("groups mixed work and preserves routine command failures in expanded details", () => {
    const at = "2026-06-20T00:00:02.000Z";
    const thought = (id: string): OrchestrationV2TurnItem => ({
      ...base(id, at, 1),
      type: "reasoning",
      text: id,
      streaming: false,
    });
    const edit = (id: string): OrchestrationV2TurnItem => ({
      ...base(id, at, 1),
      type: "file_change",
      fileName: `${id}.ts`,
    });
    const run = (id: string, exitCode = 0): OrchestrationV2TurnItem => ({
      ...command(at),
      id: TurnItemId.make(id),
      exitCode,
    });
    const read = (id: string): OrchestrationV2TurnItem => ({
      ...base(id, at, 1),
      type: "dynamic_tool",
      toolName: "read_file",
      input: { path: `${id}.ts` },
    });
    const search = (id: string): OrchestrationV2TurnItem => ({
      ...base(id, at, 1),
      type: "file_search",
      pattern: id,
      results: [],
    });
    const items = [
      thought("thought-a"),
      thought("thought-b"),
      read("read-a"),
      read("read-b"),
      search("search-a"),
      search("search-b"),
      run("cmd-a"),
      run("cmd-b"),
      edit("edit-a"),
      edit("edit-b"),
      run("failure", 1),
      run("cmd-c"),
      run("cmd-d"),
    ];
    const present = (
      input: ReadonlyArray<OrchestrationV2TurnItem>,
      expanded = new Set<RunId>(),
      expandedWorkGroups = new Set<string>(),
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(input.map((item, index) => projected(item, index))),
        null,
        expanded,
        expandedWorkGroups,
      );
    const rows = present(items);
    expect(rows).toMatchObject([
      { type: "run-fold", expanded: false, label: "Worked · changed 2 files" },
    ]);
    const expanded = present(items, new Set([runId]));
    expect(expanded[0]).toMatchObject({ id: rows[0]?.id, expanded: true });
    const activities = expanded.flatMap((row) =>
      row.type === "activity-group" ? row.activities : [],
    );
    expect(activities.map(({ projectedItem }) => projectedItem.item.id)).toEqual(
      items.map((item) => item.id),
    );
    expect(
      activities.find(({ projectedItem }) => projectedItem.item.id === "failure"),
    ).toMatchObject({
      status: "failure",
    });
    expect(present([...items, run("cmd-e")]).map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
  });

  it("hides a withdrawn reply after its replacement completes", () => {
    const reply = assistantMessage();
    const withdrawn: OrchestrationV2TurnItem = {
      ...reply,
      ...base("item-draft", "2026-06-20T00:00:02.000Z", 1),
      messageId: MessageId.make("message-draft"),
      status: "cancelled",
      text: "",
    };
    const feed = buildThreadFeed([projected(withdrawn, 0), projected(reply, 1)]);
    expect(feed).toMatchObject([{ type: "message", message: { text: "Done" } }]);
  });

  it("times a run from its own rows when the prompt above it is another run's", () => {
    // After a jump leaves a gap, the rows below it can start mid-run, under an older prompt.
    const later = RunId.make("run-2");
    const feed = buildThreadFeed([
      projected(userMessage("2026-05-20T00:00:01.000Z"), 0),
      projected({ ...command(), runId: later }, 1),
      projected({ ...assistantMessage(), runId: later }, 2),
    ]);
    const fold = deriveThreadFeedPresentation(feed, null, new Set()).find(
      (entry) => entry.type === "run-fold",
    );
    expect(fold).toMatchObject({ label: "Worked", createdAt: "2026-06-20T00:00:02.000Z" });
  });

  it("keeps async answers in question history instead of user bubbles", () => {
    const requestId = RuntimeRequestId.make("question");
    const question: OrchestrationV2TurnItem = {
      ...base("question", "2026-06-20T00:00:01.000Z", 0),
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} },
    };
    const reply: OrchestrationV2TurnItem = {
      ...userMessage(),
      id: TurnItemId.make("answer"),
      messageId: MessageId.make(`async-answer:${requestId}`),
    };
    const feed = buildThreadFeed([projected(question, 0), projected(reply, 1)]);
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      type: "activity-group",
      activities: [{ workEntry: { questionAnswer: question.questionAnswer } }],
    });
    expect(buildThreadFeed([projected(reply, 0)])[0]?.type).toBe("message");
  });

  it.each([false, true])(
    "shows an async answer that started a later run where that run begins (cache: %s)",
    (cached) => {
      const requestId = RuntimeRequestId.make("late-question");
      const inRun = (item: OrchestrationV2TurnItem, run: string, position: number) =>
        projected({ ...item, runId: RunId.make(run) }, position);
      const message = (id: string, role: "user" | "assistant"): OrchestrationV2TurnItem => ({
        ...(role === "user" ? userMessage() : assistantMessage()),
        id: TurnItemId.make(id),
        messageId: MessageId.make(id),
      });
      const answerMessageId = `async-answer:${requestId}`;
      const settledPrefix = [
        inRun(
          {
            ...base("late-question", "2026-06-20T00:00:01.000Z", 0),
            type: "user_input_request",
            requestId,
            questions: [],
            questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} },
          },
          "run-8",
          0,
        ),
        inRun(message("queued", "user"), "run-9", 1),
        inRun(message("reply-9", "assistant"), "run-9", 2),
      ];
      const rows = [
        ...settledPrefix,
        inRun(message(answerMessageId, "user"), "run-10", 3),
        inRun(message("reply-10", "assistant"), "run-10", 4),
      ];
      const cache = cached ? createThreadFeedCache() : undefined;
      if (cache) buildThreadFeed(settledPrefix, { cache });
      expect(
        buildThreadFeed(rows, { cache }).flatMap((entry) =>
          entry.type === "message" ? [entry.id] : [],
        ),
      ).toEqual(["queued", "reply-9", answerMessageId, "reply-10"]);
    },
  );

  it("returns the cached feed when its rows have not changed", () => {
    const message = (id: string, role: "user" | "assistant"): OrchestrationV2TurnItem => ({
      ...(role === "user" ? userMessage() : assistantMessage()),
      id: TurnItemId.make(id),
      messageId: MessageId.make(id),
    });
    const rows = [
      projected(message("ask", "user"), 0),
      projected(message("reply", "assistant"), 1),
    ];
    const cache = createThreadFeedCache();
    const feed = buildThreadFeed(rows, { cache });
    expect(buildThreadFeed(rows, { cache })).toBe(feed);
    expect(buildThreadFeed([...rows], { cache })).not.toBe(feed);
  });

  it.each([false, true])(
    "keeps answered questions outside settled work (attachments only: %s)",
    (attachmentsOnly) => {
      const requestId = RuntimeRequestId.make("answered-question");
      const question: OrchestrationV2TurnItem = {
        ...base("answered-question", "2026-06-20T00:00:02.500Z", 2),
        type: "user_input_request",
        requestId,
        questions: [],
        questionAnswer: {
          requestId,
          questionTextById: { color: "Which color?" },
          answers: { color: attachmentsOnly ? "" : "Blue" },
          attachmentsByQuestionId: attachmentsOnly
            ? {
                color: [
                  {
                    type: "file",
                    id: "color-file",
                    name: "color.txt",
                    mimeType: "text/plain",
                    sizeBytes: 4,
                  },
                ],
              }
            : {},
        },
      };
      const feed = buildThreadFeed([
        projected(userMessage(), 0),
        projected(command(), 1),
        projected(question, 2),
        projected(assistantMessage(), 3),
      ]);
      const presented = deriveThreadFeedPresentation(feed, null, new Set());
      expect(presented.map((entry) => entry.type)).toEqual([
        "message",
        "run-fold",
        "activity-group",
        "message",
      ]);
      expect(presented[2]).toMatchObject({
        activities: [{ workEntry: { questionAnswer: question.questionAnswer } }],
      });
      expect(
        deriveThreadFeedPresentation(feed, null, new Set([runId])).map((entry) => entry.type),
      ).toEqual(["message", "run-fold", "activity-group", "activity-group", "message"]);
    },
  );

  it("omits cached tool output and patch bodies from expanded and copied activity", () => {
    const rawOutput = "RAW_TOOL_OUTPUT";
    const items: OrchestrationV2TurnItem[] = [
      { ...command(), output: rawOutput },
      {
        ...base("dynamic-output", "2026-06-20T00:00:03.000Z", 2),
        type: "dynamic_tool",
        toolName: "example",
        input: { query: "keep input" },
        output: { text: rawOutput },
      },
      {
        ...base("file-output", "2026-06-20T00:00:04.000Z", 3),
        type: "file_change",
        fileName: "src/example.ts",
        diffStr: rawOutput,
        oldStr: rawOutput,
        newStr: rawOutput,
      },
    ];
    const activities = buildThreadFeed(items.map((item, index) => projected(item, index))).flatMap(
      (entry) => (entry.type === "activity-group" ? entry.activities : []),
    );
    expect(activities).toHaveLength(3);
    for (const activity of activities) {
      expect(activity.workEntry.detail).toBeUndefined();
      expect(activity.getFullDetail()).not.toContain(rawOutput);
      expect(activity.getCopyText()).not.toContain(rawOutput);
    }
    expect(activities[0]?.detail).toBe("vp check");
    expect(activities[1]?.getFullDetail()).toContain("keep input");
    expect(activities[2]?.detail).toBe("src/example.ts");
    expect(items[0]).toMatchObject({ output: rawOutput });
  });

  it("preserves disclosure for a read result that has no path or inputs", () => {
    const item: OrchestrationV2TurnItem = {
      ...base("read-output", "2026-06-20T00:00:02.000Z", 1),
      type: "dynamic_tool",
      toolName: "read_file",
      input: null,
      output: { text: "Retained output" },
    };
    const [group] = buildThreadFeed([projected(item, 0)]);
    expect(group).toMatchObject({
      activities: [{ canExpand: true, projectedItem: { item } }],
    });
  });

  it("counts every file of a multi-file patch", () => {
    const item: OrchestrationV2TurnItem = {
      ...base("multi-file-change", "2026-06-20T00:00:04.000Z", 3),
      type: "file_change",
      fileName: "src/a.ts",
      changes: [
        { operation: "update", path: "src/a.ts" },
        { operation: "add", path: "src/b.ts" },
        { operation: "update", path: "src/renamed.ts", oldPath: "src/original.ts" },
      ],
    };
    const activity = buildThreadFeed([projected(item, 0)]).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0]!;
    expect(workEntryRowLabel(activity.workEntry)).toBe("a.ts +2 more");
    expect(summarizeToolGroup([activity.workEntry]).summary).toBe("Changed 3 files");
  });

  it("labels a running command without command text by its status", () => {
    const item: OrchestrationV2TurnItem = {
      ...base("commandless", "2026-06-20T00:00:02.000Z", 1),
      type: "command_execution",
      title: "Ran command",
      status: "running",
      completedAt: null,
      runId: null,
      input: "",
    };
    const feed = buildThreadFeed([
      projected({ ...userMessage(), runId: null }, 0),
      projected(item, 1),
    ]);
    const activity = feed.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0]!;
    expect(workEntryRowLabel(activity.workEntry)).toBe("Running command");
    const presented = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      "2026-06-20T00:00:01.000Z",
      true,
    );
    expect(presented.find((entry) => entry.type === "run-fold")).toMatchObject({
      label: "Working",
      currentOperation: "Running a command",
      workingSince: "2026-06-20T00:00:01.000Z",
    });
  });

  it("anchors feedback before later committed turns", () => {
    const laterUser = {
      ...userMessage("2026-08-29T00:00:05.000Z"),
      id: TurnItemId.make("item-later-user"),
      messageId: MessageId.make("message-later-user"),
      ordinal: 2,
      text: "Later user turn",
    };
    const laterAssistant = {
      ...assistantMessage("2026-08-29T00:00:04.000Z"),
      id: TurnItemId.make("item-later-assistant"),
      messageId: MessageId.make("message-later-assistant"),
      ordinal: 3,
      text: "Later assistant turn",
    };
    const localMessage = (id: string, role: "user" | "assistant") => ({
      id: MessageId.make(id),
      role,
      text: id,
      turnId: null,
      streaming: false,
      createdAt: "2026-08-29T00:00:03.000Z",
      updatedAt: "2026-08-29T00:00:03.000Z",
    });
    const feed = buildThreadFeed(
      [
        projected(userMessage("2026-08-29T00:00:01.000Z"), 0),
        projected(laterUser, 1),
        projected(laterAssistant, 2),
      ],
      {
        anchoredMessages: [
          localMessage("feedback-user", "user"),
          localMessage("feedback-assistant", "assistant"),
          localMessage("message-later-user", "user"),
        ],
      },
    );
    const messages = feed.filter((entry) => entry.type === "message");

    expect(messages.map((entry) => entry.id)).toEqual([
      "message-user",
      "feedback-user",
      "feedback-assistant",
      "message-later-user",
      "message-later-assistant",
    ]);
    expect(
      messages
        .filter((entry) => entry.id.startsWith("feedback-"))
        .every((entry) => entry.message.projectedItem === undefined),
    ).toBe(true);
  });

  it("preserves authoritative V2 order instead of sorting reconstructed collections", () => {
    const rows = [
      projected(userMessage("2026-06-20T00:00:03.000Z"), 0),
      projected(command("2026-06-20T00:00:01.000Z"), 1),
      projected(assistantMessage("2026-06-20T00:00:02.000Z"), 2),
    ];

    const feed = buildThreadFeed(rows);
    expect(feed.map((entry) => entry.type)).toEqual(["message", "activity-group", "message"]);
    expect(feed.map((entry) => entry.id)).toEqual([
      "message-user",
      "local:thread-1:item-command",
      "message-assistant",
    ]);
    const activity = feed.find((entry) => entry.type === "activity-group")?.activities[0];
    expect(activity?.projectedItem).toBe(rows[1]);
    expect(activity?.getFullDetail()).toContain('"input": "vp check"');
  });

  it("keeps adjacent work from different V2 attempts in separate groups", () => {
    const firstRootNodeId = NodeId.make("node-attempt-1");
    const secondRootNodeId = NodeId.make("node-attempt-2");
    const firstCommand = { ...command(), nodeId: firstRootNodeId };
    const secondCommand = {
      ...command("2026-06-20T00:00:03.000Z"),
      id: TurnItemId.make("item-command-retry"),
      ordinal: 2,
      nodeId: secondRootNodeId,
    };
    const attempts = [
      {
        id: RunAttemptId.make("attempt-1"),
        runId,
        attemptOrdinal: 1,
        rootNodeId: firstRootNodeId,
        providerInstanceId: ProviderInstanceId.make("provider-instance-1"),
        providerThreadId: ProviderThreadId.make("provider-thread-1"),
        providerTurnId: null,
        reason: "initial",
        status: "completed",
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
      },
      {
        id: RunAttemptId.make("attempt-2"),
        runId,
        attemptOrdinal: 2,
        rootNodeId: secondRootNodeId,
        providerInstanceId: ProviderInstanceId.make("provider-instance-1"),
        providerThreadId: ProviderThreadId.make("provider-thread-1"),
        providerTurnId: null,
        reason: "retry",
        status: "completed",
        startedAt: DateTime.makeUnsafe("2026-06-20T00:00:02.000Z"),
        completedAt: DateTime.makeUnsafe("2026-06-20T00:00:03.000Z"),
      },
    ] satisfies ReadonlyArray<OrchestrationV2RunAttempt>;

    const feed = buildThreadFeed([projected(firstCommand, 0), projected(secondCommand, 1)], {
      attempts,
    });

    expect(feed).toHaveLength(2);
    expect(
      feed.map((entry) =>
        entry.type === "activity-group" ? entry.activities[0]?.attemptId : null,
      ),
    ).toEqual(["attempt-1", "attempt-2"]);
  });

  it("retains inherited and synthetic rows with their original projected identity", () => {
    const inherited = projected(command(), 0, "inherited");
    const { providerThreadId: _providerThreadId, ...forkBase } = base(
      "item-fork",
      "2026-06-20T00:00:03.000Z",
      2,
    );
    const synthetic = projected(
      {
        ...forkBase,
        type: "fork",
        source: { type: "run", threadId: sourceThreadId, runId },
        targetThreadId: threadId,
      },
      1,
      "synthetic",
    );

    const feed = buildThreadFeed([inherited, synthetic]);
    const activities = feed.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem)).toEqual([inherited, synthetic]);
    expect(activities.map((activity) => activity.projectedItem.visibility)).toEqual([
      "inherited",
      "synthetic",
    ]);
    expect(activities.at(-1)?.prominent).toBe(true);
  });

  it.each([
    ["local", undefined],
    ["inherited", undefined],
    ["synthetic", undefined],
    ["synthetic", "Forked from conversation"],
  ] as const)(
    "labels a %s fork row with title %s without exposing its target ID",
    (visibility, title) => {
      const { providerThreadId: _providerThreadId, ...forkBase } = base(
        "item-fork",
        "2026-06-20T00:00:03.000Z",
        2,
      );
      const activity = buildThreadFeed([
        projected(
          {
            ...forkBase,
            type: "fork",
            title: title ?? null,
            source: { type: "run", threadId: sourceThreadId, runId },
            targetThreadId: threadId,
          },
          0,
          visibility,
        ),
      ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []))[0]!;

      expect(workEntryRowLabel(activity.workEntry)).toBe(title ?? "Thread forked");
      expect(workEntryRowLabel(activity.workEntry, true)).toBe(title ?? "Thread forked");
      expect(activity.canExpand).toBe(true);
      expect(activity.getFullDetail()).toContain(threadId);
    },
  );

  it("keeps a progress message outside its associated work fold, with or without a run", () => {
    const middle = {
      ...assistantMessage("2026-06-20T00:00:02.500Z"),
      id: TurnItemId.make("item-middle"),
      messageId: MessageId.make("message-middle"),
      text: "Needle found in the build config.",
    };
    const items = [userMessage(), command(), middle, assistantMessage()];
    for (const runless of [false, true]) {
      const feed = buildThreadFeed(
        items.map((item, position) =>
          projected(runless ? { ...item, runId: null } : item, position),
        ),
      );
      const ids = (expanded: ReadonlySet<RunId>) =>
        deriveThreadFeedPresentation(feed, null, expanded).map((entry) => entry.id);
      const foldRunId = messageFoldRunId(
        feed,
        "message-middle",
        deriveThreadFeedPresentation(feed, null, new Set()),
      );
      expect(foldRunId, String(runless)).toBe(runless ? "runless:message-user" : runId);
      expect(ids(new Set())).toContain("message-middle");
      expect(ids(new Set([foldRunId!]))).toContain("message-middle");
    }
    expect(
      messageFoldRunId(buildThreadFeed([projected(userMessage(), 0)]), "message-user", []),
    ).toBe(null);
  });

  it("keeps every assistant message visible while folding routine work", () => {
    const opening = {
      ...assistantMessage("2026-06-20T00:00:01.500Z"),
      id: TurnItemId.make("item-opening"),
      messageId: MessageId.make("message-opening"),
      text: "I will check the deployment configuration.",
    };
    const middle = {
      ...assistantMessage("2026-06-20T00:00:02.500Z"),
      id: TurnItemId.make("item-middle"),
      messageId: MessageId.make("message-middle"),
      text: "The configuration is valid; checking the build next.",
    };
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(opening, 1),
      projected(command(), 2),
      projected(middle, 3),
      projected(assistantMessage(), 4),
    ]);
    const latestRun = {
      runId,
      status: "completed" as const,
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:03.000Z",
    };

    const collapsed = deriveThreadFeedPresentation(feed, latestRun, new Set());
    expect(collapsed.map((entry) => entry.id)).toEqual([
      "message-user",
      "message-opening",
      "run-fold:run-1",
      "message-middle",
      "message-assistant",
    ]);
    expect(collapsed[2]).toMatchObject({ type: "run-fold", activityRunId: runId });

    const expanded = deriveThreadFeedPresentation(feed, latestRun, new Set([runId]));
    expect(expanded.map((entry) => entry.type)).toEqual([
      "message",
      "message",
      "run-fold",
      "activity-group",
      "message",
      "message",
    ]);
    const anchor = {
      ...command(),
      deferredWork: { cursor: "old-work", itemCount: 100, lastOrdinal: 100 },
    };
    const deferredFeed = buildThreadFeed([projected(userMessage(), 0), projected(anchor, 1)]);
    const running = { ...latestRun, status: "running" as const, completedAt: null };
    const deferredRows = deriveThreadFeedPresentation(deferredFeed, running, new Set());
    const disclosure = deferredRows.find((entry) => entry.type === "run-fold");
    expect(disclosure).toMatchObject({ deferredWorkItemIds: [anchor.id], expanded: false });
    if (disclosure?.type !== "run-fold") throw new Error("Expected deferred work disclosure");
    const expandedDeferred = deriveThreadFeedPresentation(
      deferredFeed,
      running,
      new Set([disclosure.runId]),
    );
    expect(expandedDeferred.find((entry) => entry.type === "run-fold")).toMatchObject({
      deferredWorkItemIds: [anchor.id],
      expanded: true,
    });
    expect(expanded[4]).toMatchObject({ message: { id: middle.messageId, text: middle.text } });

    const active = deriveThreadFeedPresentation(
      feed,
      { ...latestRun, status: "running", completedAt: null },
      new Set(),
    );
    expect(active.filter((entry) => entry.type === "message").map((entry) => entry.id)).toEqual([
      "message-user",
      "message-opening",
      "message-middle",
      "message-assistant",
    ]);
  });

  it("omits the work fold when a response has only assistant messages", () => {
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:02.000Z"),
          id: TurnItemId.make("item-opening"),
          messageId: MessageId.make("message-opening"),
          text: "The result is ready.",
        },
        1,
      ),
      projected(assistantMessage(), 2),
    ]);

    const presented = deriveThreadFeedPresentation(feed, null, new Set());
    expect(presented.map((entry) => entry.id)).toEqual([
      "message-user",
      "message-opening",
      "message-assistant",
    ]);
  });

  it("drops blank replies and treats subagent items as real work", () => {
    const subagent: OrchestrationV2TurnItem = {
      ...base("item-subagent", "2026-06-20T00:00:02.000Z", 2),
      type: "subagent",
      subagentId: NodeId.make("child-agent"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: sourceThreadId,
      prompt: "Review the diff",
      result: "Approved",
    };
    const reply = (id: string, updatedAt: string, text: string) => ({
      ...assistantMessage(updatedAt),
      id: TurnItemId.make(`item-${id}`),
      messageId: MessageId.make(`message-${id}`),
      text,
    });
    // Long enough to be kept when nothing but housekeeping follows it.
    const plan = reply(
      "plan",
      "2026-06-20T00:00:01.500Z",
      "Round 2 scope covers the fold guard in client-runtime, the web and mobile timeline mappers, and the ACP closing-segment narration filter. Both reviewers get the same brief before we open the pull request.",
    );
    const presentedIds = (...work: OrchestrationV2TurnItem[]) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(
          [
            userMessage(),
            plan,
            ...work,
            reply("final", "2026-06-20T00:00:03.000Z", "Both reviewers approved."),
            reply("blank", "2026-06-20T00:00:04.000Z", "   "),
          ].map((item, index) => projected(item, index)),
        ),
        null,
        new Set(),
      ).map((entry) => entry.id);

    expect(presentedIds()).toEqual(["message-user", "message-plan", "message-final"]);
    expect(presentedIds(subagent)).toEqual([
      "message-user",
      "message-plan",
      "run-fold:run-1",
      "message-final",
    ]);
  });

  it("keeps a substantive reply visible before a trailing watch_pull_request wrap-up", () => {
    const watchTool: OrchestrationV2TurnItem = {
      ...base("item-watch", "2026-06-20T00:00:03.000Z", 3),
      type: "dynamic_tool",
      toolName: "mcp__t3-code__watch_pull_request",
      input: { number: 25632 },
      output: { watching: true },
    };
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(command("2026-06-20T00:00:01.000Z"), 1),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:02.000Z"),
          id: TurnItemId.make("item-summary"),
          messageId: MessageId.make("message-summary"),
          text: "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
        },
        2,
      ),
      projected(watchTool, 3),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:04.000Z"),
          id: TurnItemId.make("item-final"),
          messageId: MessageId.make("message-final"),
          text: "Watching #25632. I'll continue when checks arrive.",
        },
        4,
      ),
    ]);

    const presented = deriveThreadFeedPresentation(feed, null, new Set());
    expect(presented.map((entry) => entry.id)).toEqual([
      "message-user",
      "run-fold:run-1",
      "message-summary",
      "run-fold:run-1:after:message-summary",
      "message-final",
    ]);
  });

  it("splits a settled turn's work fold at a steer", () => {
    const steer = {
      ...userMessage("2026-06-20T00:00:04.000Z"),
      id: TurnItemId.make("item-steer"),
      messageId: MessageId.make("message-steer"),
      inputIntent: "steer" as const,
    };
    const after = { ...command("2026-06-20T00:00:06.000Z"), id: TurnItemId.make("item-after") };
    const progress = {
      ...assistantMessage("2026-06-20T00:00:07.000Z"),
      id: TurnItemId.make("item-progress"),
      messageId: MessageId.make("message-progress"),
    };
    const feed = buildThreadFeed(
      [
        userMessage(),
        command(),
        steer,
        after,
        progress,
        assistantMessage("2026-06-20T00:00:09.000Z"),
      ].map((item, position) => projected(item, position)),
    );

    expect(
      deriveThreadFeedPresentation(feed, null, new Set()).map((entry) =>
        entry.type === "message" ? entry.id : entry.type,
      ),
    ).toEqual([
      "message-user",
      "run-fold",
      "message-steer",
      "run-fold",
      "message-progress",
      "message-assistant",
    ]);
    const foldRunId = messageFoldRunId(
      feed,
      "message-progress",
      deriveThreadFeedPresentation(feed, null, new Set()),
    );
    expect(
      deriveThreadFeedPresentation(feed, null, new Set([foldRunId!])).map((entry) =>
        entry.type === "message" ? entry.id : entry.type,
      ),
    ).toEqual([
      "message-user",
      "run-fold",
      "message-steer",
      "run-fold",
      "activity-group",
      "message-progress",
      "message-assistant",
    ]);

    // Hiding tools leaves no output before the steer, so nothing splits there.
    const hideAll = (expanded: ReadonlySet<RunId>) =>
      deriveThreadFeedPresentation(feed, null, expanded, new Set(), null, false, undefined, {
        toolCallVisibility: "hideAll",
        revealedMessageId: null,
      });
    const hiddenToolsFoldRunId = messageFoldRunId(feed, "message-progress", hideAll(new Set()));
    expect(hideAll(new Set([hiddenToolsFoldRunId!])).map((entry) => entry.id)).toContain(
      "message-progress",
    );
  });

  it("folds subagents while keeping created-thread and fork cards visible", () => {
    const { providerThreadId: _providerThreadId, ...forkBase } = base(
      "item-fork",
      "2026-06-20T00:00:02.000Z",
      2,
    );
    const resourceItems = [
      {
        ...base("item-subagent", "2026-06-20T00:00:01.500Z", 1),
        type: "subagent",
        subagentId: NodeId.make("child-agent"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: sourceThreadId,
        prompt: "Inspect the deployment configuration",
        result: "Configuration is valid",
      },
      {
        ...forkBase,
        type: "fork",
        source: { type: "run", threadId, runId },
        targetThreadId: sourceThreadId,
      },
      {
        ...base("item-created-thread", "2026-06-20T00:00:04.000Z", 4),
        type: "thread_created",
        targetThreadId: sourceThreadId,
        targetRunId: null,
        targetProviderInstanceId: ProviderInstanceId.make("codex"),
        targetModel: "gpt-5.4",
      },
    ] satisfies ReadonlyArray<OrchestrationV2TurnItem>;
    const projectedResources = [
      projected(resourceItems[0]!, 1),
      projected(resourceItems[1]!, 2),
      projected(resourceItems[2]!, 4),
    ];
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projectedResources[0]!,
      projectedResources[1]!,
      projected(command("2026-06-20T00:00:03.000Z"), 3),
      projectedResources[2]!,
      projected(assistantMessage("2026-06-20T00:00:05.000Z"), 5),
    ]);

    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.map((entry) => entry.type)).toEqual([
      "message",
      "run-fold",
      "activity-group",
      "run-fold",
      "activity-group",
      "message",
    ]);
    expect(collapsed[1]).toMatchObject({
      type: "run-fold",
      createdAt: "2026-06-20T00:00:01.500Z",
    });
    expect(
      collapsed.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem)
          : [],
      ),
    ).toEqual(projectedResources.slice(1));
    const expanded = deriveThreadFeedPresentation(feed, null, new Set([runId]));
    expect(
      expanded.some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((activity) => activity.projectedItem.item.type === "subagent"),
      ),
    ).toBe(true);
  });

  it("keeps live children and background commands visible after the provider turn ends", () => {
    const subagent = (
      id: string,
      updatedAt: string,
      ordinal: number,
      status: OrchestrationV2TurnItem["status"],
    ): OrchestrationV2TurnItem => ({
      ...base(id, updatedAt, ordinal),
      providerTurnId: ProviderTurnId.make("provider-turn-1"),
      status,
      completedAt: status === "running" ? null : DateTime.makeUnsafe(updatedAt),
      type: "subagent",
      subagentId: NodeId.make(id),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: sourceThreadId,
      prompt: `Inspect ${id}`,
      result: null,
    });
    const latestRun = {
      runId,
      status: "completed" as const,
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:05.000Z",
    };
    const present = (
      children: ReadonlyArray<OrchestrationV2TurnItem>,
      turn: ThreadFeedLatestRun = latestRun,
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([
          projected(userMessage(), 0),
          projected(command("2026-06-20T00:00:02.000Z"), 1),
          ...children.map((child, index) => projected(child, index + 2)),
          projected(assistantMessage("2026-06-20T00:00:05.000Z"), 5),
        ]),
        turn,
        new Set(),
        new Set(),
        turn.startedAt,
      );
    const visibleSubagentIds = (presented: ReadonlyArray<ThreadFeedEntry>) =>
      presented.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.flatMap((activity) =>
              activity.projectedItem.item.type === "subagent"
                ? [activity.projectedItem.item.id]
                : [],
            )
          : [],
      );

    const live = present([subagent("item-live", "2026-06-20T00:00:03.000Z", 2, "running")]);
    expect(live.map((entry) => entry.type)).toEqual([
      "message",
      "run-fold",
      "activity-group",
      "message",
    ]);
    expect(visibleSubagentIds(live)).toEqual(["item-live"]);

    const mixed = present([
      subagent("item-done", "2026-06-20T00:00:03.000Z", 2, "completed"),
      subagent("item-live", "2026-06-20T00:00:04.000Z", 3, "running"),
    ]);
    expect(visibleSubagentIds(mixed)).toEqual(["item-done", "item-live"]);

    const finished = present([subagent("item-done", "2026-06-20T00:00:03.000Z", 2, "completed")]);
    expect(finished.map((entry) => entry.type)).toEqual(["message", "run-fold", "message"]);

    const childStillRunning = subagent("item-live", "2026-06-20T00:00:03.000Z", 2, "running");
    const backgroundCommand = {
      ...command("2026-06-20T00:00:04.000Z"),
      id: TurnItemId.make("background-command"),
      status: "running" as const,
      completedAt: null,
      completionWake: "always" as const,
    };
    const providerEnded = present([childStillRunning, backgroundCommand], {
      ...latestRun,
      status: "running",
      completedAt: null,
      turnEnded: true,
    });
    expect(visibleSubagentIds(providerEnded)).toEqual([childStillRunning.id]);
    const backgroundIsVisible = providerEnded.some(
      (entry) =>
        (entry.type === "activity-group" &&
          entry.activities.some(
            ({ projectedItem }) => projectedItem.item.id === backgroundCommand.id,
          )) ||
        (entry.type === "work-toggle" && entry.groupId.endsWith(backgroundCommand.id)),
    );
    expect(backgroundIsVisible).toBe(true);
    expect(providerEnded.some((entry) => entry.type === "run-fold" && entry.workingSince)).toBe(
      false,
    );
    expect(providerEnded.some((entry) => entry.type === "thinking")).toBe(false);
  });

  it("folds each run of a provider-native subagent thread like a normal turn", () => {
    const runless = <T extends OrchestrationV2TurnItem>(item: T, id: string, ordinal: number) => ({
      ...item,
      id: TurnItemId.make(id),
      runId: null,
      ordinal,
    });
    const prompt = (id: string, ordinal: number, at: string) =>
      runless(
        { ...userMessage(at), messageId: MessageId.make(id), creationSource: "provider" as const },
        id,
        ordinal,
      );
    const answer = (id: string, ordinal: number, at: string) =>
      runless({ ...assistantMessage(at), messageId: MessageId.make(id) }, id, ordinal);
    const { exitCode: _exitCode, ...completedCommand } = command("2026-06-20T00:01:17.000Z");
    const feed = (resumeRunning: boolean) =>
      buildThreadFeed(
        [
          prompt("launch", 1, "2026-06-20T00:00:00.000Z"),
          runless(command("2026-06-20T00:00:04.000Z"), "launch-ls", 2),
          answer("launch-answer", 3, "2026-06-20T00:00:08.000Z"),
          prompt("resume", 4, "2026-06-20T00:01:12.000Z"),
          resumeRunning
            ? runless(
                { ...completedCommand, status: "running", completedAt: null, output: "" },
                "resume-ls",
                5,
              )
            : runless(command("2026-06-20T00:01:17.000Z"), "resume-ls", 5),
          ...(resumeRunning ? [] : [answer("resume-answer", 6, "2026-06-20T00:01:20.000Z")]),
        ].map((item, position) => projected(item, position)),
      );
    const shape = (entries: ReadonlyArray<ThreadFeedEntry>) =>
      entries.map((entry) =>
        entry.type === "run-fold"
          ? `fold:${entry.label}`
          : entry.type === "message"
            ? `${entry.message.role}:${entry.message.id}`
            : entry.type,
      );

    const settled = deriveThreadFeedPresentation(feed(false), null, new Set());
    expect(shape(settled)).toEqual([
      "user:launch",
      "fold:Worked for 4s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 5s",
      "assistant:resume-answer",
    ]);
    const launchFold = settled.find((entry) => entry.type === "run-fold");
    if (launchFold?.type !== "run-fold") throw new Error("Expected the launch fold");
    expect(
      shape(deriveThreadFeedPresentation(feed(false), null, new Set([launchFold.runId]))),
    ).toEqual([
      "user:launch",
      "fold:Worked for 4s",
      "activity-group",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 5s",
      "assistant:resume-answer",
    ]);

    const working = deriveThreadFeedPresentation(
      feed(true),
      null,
      new Set(),
      new Set(),
      "2026-06-20T00:01:12.000Z",
      true,
    );
    expect(shape(working)).toEqual([
      "user:launch",
      "fold:Worked for 4s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Working",
    ]);
    // The live row stands where the settled fold lands, under a key of its own.
    expect(working[4]?.id).toBe(`${settled[4]?.id}:live`);
  });

  it("keeps imported V1 turns folded once the thread's first V2 run starts", () => {
    const imported = <T extends OrchestrationV2TurnItem>(item: T, id: string) => ({
      ...item,
      id: TurnItemId.make(id),
      runId: null,
    });
    const presented = (start: OrchestrationV2TurnItem) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(
          [
            imported(userMessage("2026-06-20T00:00:00.000Z"), "imported-prompt"),
            imported(
              {
                ...assistantMessage("2026-06-20T00:00:02.000Z"),
                messageId: MessageId.make("update"),
              },
              "imported-update",
            ),
            imported(command("2026-06-20T00:00:04.000Z"), "imported-ls"),
            imported(
              {
                ...assistantMessage("2026-06-20T00:00:08.000Z"),
                messageId: MessageId.make("answer"),
              },
              "imported-answer",
            ),
            start,
          ].map((item, position) => projected(item, position)),
        ),
        { runId, status: "running", startedAt: "2026-06-20T00:01:00.000Z", completedAt: null },
        new Set(),
        new Set(),
        "2026-06-20T00:01:00.000Z",
      )
        .slice(0, 3)
        .map((entry) => (entry.type === "message" ? entry.message.role : entry.type));

    expect(
      presented({
        ...userMessage("2026-06-20T00:01:00.000Z"),
        id: TurnItemId.make("new-prompt"),
        messageId: MessageId.make("new-prompt"),
      }),
    ).toEqual(["user", "assistant", "run-fold"]);
    expect(
      presented({
        ...base("wake", "2026-06-20T00:01:00.000Z", 4),
        type: "notification",
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "Background task finished",
      }),
    ).toEqual(["user", "assistant", "run-fold"]);
  });

  it("keeps a provider-native subagent's runless tool call live while it works", () => {
    const startedAt = "2026-06-20T00:00:01.000Z";
    const { exitCode: _exitCode, ...completedCommand } = command();
    const runningCommand: OrchestrationV2TurnItem = {
      ...completedCommand,
      runId: null,
      status: "running",
      completedAt: null,
      output: "",
    };
    const feed = buildThreadFeed([
      projected({ ...userMessage(), runId: null }, 0),
      projected(runningCommand, 1),
    ]);

    const presented = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      startedAt,
      true,
    );
    expect(presented.find((entry) => entry.type === "run-fold")).toMatchObject({
      id: "run-fold:runless:message-user:live",
      label: "Working",
      currentOperation: "Running a command",
      workingSince: startedAt,
    });
    expect(presented.some((entry) => entry.type === "thinking")).toBe(false);
  });

  // regression: #40551 a finished status after the children is the parent parking, not new work
  it("keeps waiting on running subagents after the parent's finished status", () => {
    const child = (
      id: string,
      ordinal: number,
      status: "running" | "completed",
    ): OrchestrationV2TurnItem => ({
      ...base(id, `2026-06-20T00:00:0${ordinal}.000Z`, ordinal),
      status,
      completedAt:
        status === "running" ? null : DateTime.makeUnsafe(`2026-06-20T00:00:0${ordinal}.000Z`),
      type: "subagent",
      subagentId: NodeId.make(id),
      origin: "provider_native",
      driver: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      childThreadId: null,
      prompt: `Read ${id}`,
      result: null,
    });
    const startedAt = "2026-06-20T00:00:01.000Z";
    const latestRun = { runId, status: "running" as const, startedAt, completedAt: null };
    const present = (tail: ReadonlyArray<OrchestrationV2TurnItem>) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([
          projected(userMessage(), 0),
          projected(child("a", 2, "running"), 1),
          projected(child("b", 3, "completed"), 2),
          projected(child("c", 4, "running"), 3),
          ...tail.map((item, index) => projected(item, index + 4)),
        ]),
        latestRun,
        new Set(),
        new Set(),
        startedAt,
      );
    const workingLabel = (rows: ReadonlyArray<ThreadFeedEntry>) => {
      const row = rows.find((entry) => entry.type === "run-fold" && entry.workingSince);
      return row?.type === "run-fold" ? row.currentOperation : undefined;
    };
    expect(
      workingLabel(
        present([
          {
            ...assistantMessage("2026-06-20T00:00:05.000Z"),
            id: TurnItemId.make("status"),
            messageId: MessageId.make("status"),
            text: "Subagents launched; waiting for them to report back.",
          },
        ]),
      ),
    ).toBe("Waiting on 2 subagents");
    expect(
      workingLabel(
        present([
          {
            ...assistantMessage("2026-06-20T00:00:05.000Z"),
            id: TurnItemId.make("foreign"),
            messageId: MessageId.make("foreign"),
            runId: RunId.make("run-2"),
            text: "Earlier answer.",
          },
        ]),
      ),
    ).toBeUndefined();
  });

  it("drops the live row once the provider turn ends and quiets it while the reply streams", () => {
    const startedAt = "2026-04-01T00:00:01.000Z";
    const run = { runId, status: "running" as const, startedAt, completedAt: null };
    expect(
      deriveThreadFeedPresentation(
        [],
        { ...run, turnEnded: true },
        new Set(),
        new Set(),
        startedAt,
      ).map((row) => row.type),
    ).toEqual([]);
    const streamingReply = buildThreadFeed([
      projected(userMessage(), 0),
      projected({ ...assistantMessage(), streaming: true }, 1),
    ]);
    // Providers like Antigravity leave a finished reply streaming until their next item arrives.
    const streamingRows = deriveThreadFeedPresentation(
      streamingReply,
      run,
      new Set(),
      new Set(),
      startedAt,
    );
    expect(streamingRows.map((row) => row.type)).toEqual(["message", "message", "run-fold"]);
    expect(streamingRows[2]).toMatchObject({ quiet: true, workingSince: startedAt });
  });
  it("hides tool calls or everything but the final answer", () => {
    const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
    const say = (name: string, second: number, user = false, steer = false) => ({
      ...(user ? userMessage(at(second)) : assistantMessage(at(second))),
      id: TurnItemId.make(name),
      messageId: MessageId.make(name),
      text: name,
      ...(steer ? { inputIntent: "steer" as const } : {}),
    });
    const ran = (name: string, second: number, status: "completed" | "failed") => ({
      ...command(at(second)),
      id: TurnItemId.make(name),
      status,
    });
    const [user, step, passed, failed, final] = [
      say("user", 1, true),
      say("step", 2),
      ran("passed", 3, "completed"),
      ran("failed", 4, "failed"),
      say("final", 5),
    ];
    const running = { runId, status: "running" as const, startedAt: at(1), completedAt: null };
    const rows = (
      items: ReadonlyArray<OrchestrationV2TurnItem>,
      toolCallVisibility: "hideSuccessful" | "hideAll" | "zen",
      latestRun: ThreadFeedLatestRun | null = null,
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(items.map((item, index) => projected(item, index))),
        latestRun,
        new Set([runId]),
        new Set(),
        latestRun ? at(1) : null,
        false,
        undefined,
        { toolCallVisibility, revealedMessageId: null },
      ).map((row) =>
        row.type === "activity-group"
          ? row.activities.map((activity) => activity.projectedItem.item.id).join("+")
          : row.type === "thinking"
            ? `thinking:${row.label ?? ""}`
            : row.type === "run-fold"
              ? "fold"
              : row.type === "work-toggle"
                ? row.summary
                : row.id,
      );

    const turn = [user, step, passed, failed, final];
    expect(rows(turn, "hideSuccessful")).toEqual(["user", "step", "fold", "failed", "final"]);
    expect(rows(turn, "hideAll")).toEqual(["user", "step", "fold", "failed", "final"]);
    expect(rows(turn, "zen")).toEqual(["user", "Ran 1 command", "final"]);
    const [steer, answer] = [say("steer", 2, true, true), say("answer", 3)];
    expect(rows([user, steer, answer, final], "zen")).toEqual(["user", "steer", "answer", "final"]);
    const commentary = { ...step, phase: "commentary" as const };
    expect(rows([user, commentary, steer, final], "zen")).toEqual(["user", "steer", "final"]);
    for (const phase of ["commentary", "partial_answer", "final_answer", undefined] as const) {
      const partial = { ...answer, ...(phase === undefined ? {} : { phase }) };
      const interrupted = buildThreadFeed(
        [user, passed, partial, steer, final].map((item, index) => projected(item, index)),
      );
      expect(
        deriveThreadFeedPresentation(interrupted, null, new Set()).some(
          (row) => row.type === "message" && row.message.id === answer.messageId,
        ),
      ).toBe(true);
      expect(rows([user, partial, steer, final], "zen").includes("answer")).toBe(
        phase === "final_answer",
      );
    }
    const confirmed = { ...answer, phase: "final_answer" as const };
    const continued = buildThreadFeed(
      [user, confirmed, passed, final].map((item, index) => projected(item, index)),
    );
    expect(
      deriveThreadFeedPresentation(continued, null, new Set()).some(
        (row) => row.type === "message" && row.message.id === answer.messageId,
      ),
    ).toBe(true);
    expect(rows([user, confirmed, passed, final], "zen")).toEqual(["user", "answer", "final"]);
    expect(rows([user, steer, step, passed, final], "zen")).toEqual(["user", "steer", "final"]);
    expect(rows([user, steer, answer, step], "zen", running)).toEqual([
      "user",
      "steer",
      "answer",
      "thinking:step",
    ]);
    expect(rows([user, step, passed], "zen", running)).toEqual(["user", "thinking:step"]);
    expect(rows(turn, "zen", { ...running, turnEnded: true })).toEqual([
      "user",
      "Ran 1 command",
      "final",
    ]);
    const nextRun = { ...running, runId: RunId.make("run-2") };
    const followUp = { ...say("follow-up", 6, true), runId: nextRun.runId };
    expect(rows([...turn, followUp], "zen", nextRun)).toEqual([
      "user",
      "Ran 1 command",
      "final",
      "follow-up",
      "thinking:",
    ]);
    const wake: OrchestrationV2TurnItem = {
      ...base("wake", at(6), 5),
      runId: nextRun.runId,
      type: "notification",
      source: { kind: "background_task" },
      outcome: "completed",
      summary: "Task finished",
    };
    expect(rows([user, final, wake], "zen", nextRun)).toEqual([
      "user",
      "final",
      "wake",
      "thinking:",
    ]);
  });
});

describe("retained v2 feed presentation", () => {
  it("retains unchanged rows while the assistant streams", () => {
    const rows = [
      projected(userMessage(), 0),
      projected(command(), 1),
      projected({ ...assistantMessage(), streaming: true }, 2),
    ];
    const latestRun = {
      runId,
      status: "running" as const,
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: null,
    };
    const before = buildThreadFeed(rows);
    const beforePresentation = deriveThreadFeedPresentation(
      before,
      latestRun,
      new Set(),
      new Set(),
      latestRun.startedAt,
    );
    const after = buildThreadFeed([
      rows[0]!,
      rows[1]!,
      projected(
        { ...assistantMessage("2026-06-20T00:00:04.000Z"), text: "Still working", streaming: true },
        2,
      ),
    ]);
    const afterPresentation = deriveThreadFeedPresentation(
      after,
      latestRun,
      new Set(),
      new Set(),
      latestRun.startedAt,
    );
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[2]);
    expect(afterPresentation[0]).toBe(beforePresentation[0]);
    expect(afterPresentation[1]).toBe(beforePresentation[1]);
  });

  it.each([
    { envelope: "direct", output: { taskId: "a" } },
    { envelope: "structured", output: { structuredContent: { taskId: "a" } } },
    { envelope: "text", output: { content: [{ type: "text", text: '{"taskId":"a"}' }] } },
  ])(
    "folds matched $envelope delegations without hiding pending, failed or unmatched calls",
    ({ output }) => {
      const agent = (
        id: string,
        index: number,
        origin = "app_owned" as "app_owned" | "provider_native",
      ) =>
        projected(
          {
            ...base(id, "2026-06-20T00:00:01.000Z", index),
            type: "subagent",
            subagentId: NodeId.make(id),
            origin,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            childThreadId: ThreadId.make(`child-${id}`),
            prompt: "Identical task",
            result: "Done",
          },
          index,
        );
      const delegation = (
        id: string,
        index: number,
        overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>> = {},
      ) =>
        projected(
          {
            ...base(id, "2026-06-20T00:00:02.000Z", index),
            type: "dynamic_tool",
            toolName: "t3-code.delegate_task",
            input: { task: "Identical task" },
            output,
            ...overrides,
          },
          index,
        );
      const feed = buildThreadFeed([
        agent("a", 1),
        delegation("matched", 2),
        agent("b", 3),
        delegation("pending", 4, { status: "running", output: null }),
        delegation("unmatched", 5, { output: { taskId: "missing" } }),
        delegation("failed", 6, { status: "failed" }),
        delegation("error-output", 7, { output: { taskId: "a", isError: true } }),
        delegation("other-run", 8, { runId: RunId.make("other-run") }),
        agent("native", 9, "provider_native"),
        delegation("native-delegation", 10, { output: { taskId: "native" } }),
      ]);
      const groups = feed.flatMap((entry) =>
        entry.type === "activity-group"
          ? [entry.activities.map((activity) => activity.projectedItem.item.id)]
          : [],
      );
      expect(groups[0]).toEqual(["a", "b"]);
      expect(groups.flat()).toEqual([
        "a",
        "b",
        "pending",
        "unmatched",
        "failed",
        "error-output",
        "other-run",
        "native",
        "native-delegation",
      ]);
      const presented = deriveThreadFeedPresentation(
        feed,
        null,
        new Set([runId, RunId.make("other-run")]),
      );
      expect(
        presented.find(
          (entry) =>
            entry.type === "activity-group" && entry.activities[0]?.projectedItem.item.id === "a",
        )?.continuesWorkLog,
      ).toBeUndefined();
    },
  );

  it("groups only adjacent subagents in the same run, keeping their child links", () => {
    const agent = (id: string, index: number, agentRunId = runId) =>
      projected(
        {
          ...base(id, `2026-06-20T00:00:0${index}.000Z`, index),
          type: "subagent",
          runId: agentRunId,
          subagentId: NodeId.make(id),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make(`child-${id}`),
          prompt: "Solve the puzzle",
          result: "Done",
        },
        index,
      );
    const feed = buildThreadFeed([
      agent("a", 1),
      agent("b", 2),
      projected(command("2026-06-20T00:00:03.000Z"), 3),
      agent("c", 4),
      agent("d", 5, RunId.make("other-run")),
    ]);
    expect(
      feed.flatMap((entry) =>
        entry.type === "activity-group"
          ? [entry.activities.map((activity) => activity.projectedItem.item.id)]
          : [],
      ),
    ).toEqual([["a", "b"], ["item-command"], ["c"], ["d"]]);
    const presented = deriveThreadFeedPresentation(
      feed,
      null,
      new Set([runId, RunId.make("other-run")]),
    );
    const groups = presented.flatMap((entry) =>
      entry.type === "activity-group" && entry.activities[0]?.projectedItem.item.type === "subagent"
        ? [entry]
        : [],
    );
    expect(groups.map((entry) => entry.activities.length)).toEqual([2, 1, 1]);
    expect(groups[0]?.activities.map((activity) => activity.projectedItem.item)).toMatchObject([
      { childThreadId: "child-a" },
      { childThreadId: "child-b" },
    ]);
  });
});

describe("subagent continued by a later turn", () => {
  const run2 = RunId.make("run-2");
  const at = (second: number) => `2026-10-09T10:00:${String(second).padStart(2, "0")}.000Z`;
  const item = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...base(id, at(second), ordinal),
    runId: itemRunId,
  });
  const user = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...item(id, itemRunId, ordinal, second),
    type: "user_message" as const,
    messageId: MessageId.make(id),
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    inputIntent: "turn_start" as const,
    text: `Prompt ${id}`,
    attachments: [],
  });
  const assistant = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...item(id, itemRunId, ordinal, second),
    type: "assistant_message" as const,
    messageId: MessageId.make(id),
    text: `Answer ${id}`,
    streaming: false,
  });
  const reasoning = (id: string, itemRunId: RunId, ordinal: number, second: number) => ({
    ...item(id, itemRunId, ordinal, second),
    type: "reasoning" as const,
    text: "Thinking",
    streaming: false,
  });
  const items: OrchestrationV2TurnItem[] = [
    user("prompt-1", runId, 1_000_001, 0),
    reasoning("reasoning-1", runId, 1_000_002, 1),
    {
      ...item("subagent", run2, 1_000_003, 2),
      type: "subagent",
      subagentId: NodeId.make("subagent"),
      origin: "provider_native",
      driver: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      childThreadId: null,
      prompt: "Research the bug",
      result: "Found it",
    },
    assistant("answer-1", runId, 1_000_004, 3),
    user("prompt-2", run2, 2_000_001, 30),
    reasoning("reasoning-2", run2, 2_000_002, 31),
    assistant("answer-2", run2, 2_000_003, 32),
    {
      ...item("send-message", run2, 2_000_004, 33),
      type: "dynamic_tool",
      toolName: "SendMessage",
      input: { to: "subagent" },
      output: "Sent",
    },
    assistant("closing-2", run2, 2_000_005, 41),
  ];

  it("keeps resumed child work in its original turn and splits at the later assistant update", () => {
    const present = (running: boolean) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(
          (running ? items.slice(0, -1) : items).map((entry, index) => projected(entry, index)),
        ),
        {
          runId: run2,
          status: running ? "running" : "completed",
          startedAt: at(30),
          completedAt: running ? null : at(41),
        },
        new Set(),
        new Set(),
        running ? at(30) : null,
      );

    const settled = present(false);
    expect(settled.map((entry) => entry.id)).toEqual([
      "prompt-1",
      `run-fold:${runId}`,
      "answer-1",
      "prompt-2",
      `run-fold:${run2}`,
      "answer-2",
      `run-fold:${run2}:after:answer-2`,
      "closing-2",
    ]);
    const live = present(true);
    // Earlier blocks keep their settled rows; the live row stands for the current block.
    expect(live.map((entry) => entry.id)).toEqual([
      ...settled.slice(0, -2).map((entry) => entry.id),
      `run-fold:${run2}:live`,
    ]);
    expect(live.filter((entry) => entry.type === "run-fold" && entry.workingSince)).toMatchObject([
      { id: `run-fold:${run2}:live`, workingSince: at(30) },
    ]);
  });

  it("points the reused live row at the run's current activity block", () => {
    const live = (count: number) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(items.slice(0, count).map((entry, index) => projected(entry, index))),
        { runId: run2, status: "running", startedAt: at(30), completedAt: null },
        new Set(),
        new Set(),
        at(30),
      ).find((entry) => entry.id === `run-fold:${run2}:live`);

    expect(live(items.length - 3)).toMatchObject({ currentOperation: "Thinking", runId: run2 });
    // The agent's latest progress note names what it is doing.
    expect(live(items.length - 2)).toMatchObject({
      currentOperation: "Answer answer-2",
      runId: `${run2}:after:answer-2`,
    });
  });

  it("puts the live fold after a plan the settled fold leaves in view", () => {
    const planned = buildThreadFeed(
      [
        user("prompt", run2, 1, 0),
        {
          ...item("plan", run2, 2, 1),
          type: "proposed_plan",
          planId: "plan",
          markdown: "The plan",
          streaming: false,
        } as OrchestrationV2TurnItem,
        reasoning("reasoning", run2, 3, 2),
        assistant("closing", run2, 4, 9),
      ].map((entry, index) => projected(entry, index)),
    );
    const ids = (running: boolean) =>
      deriveThreadFeedPresentation(
        planned,
        running
          ? { runId: run2, status: "running", startedAt: at(0), completedAt: null }
          : { runId: run2, status: "completed", startedAt: at(0), completedAt: at(9) },
        new Set(),
        new Set(),
        running ? at(0) : null,
      ).map((entry) => entry.id);
    const settledIds = ids(false);
    const foldIndex = settledIds.indexOf(`run-fold:${run2}`);
    expect(foldIndex).toBeGreaterThan(1);
    expect(ids(true).indexOf(`run-fold:${run2}`)).toBe(foldIndex);
  });
});

it("uses one live fold after a steer and preserves the preceding reasoning detail", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const thought = (id: string): OrchestrationV2TurnItem => ({
    ...base(id, at, 1),
    type: "reasoning",
    status: "running",
    completedAt: null,
    streaming: true,
    text: id,
  });
  const first = thought("first-thought");
  const next = thought("next-thought");
  const steer = { ...userMessage(at), inputIntent: "steer" as const };
  const tool = { ...command(at), status: "running" as const, completedAt: null };
  const rows = (items: ReadonlyArray<OrchestrationV2TurnItem>, expanded = new Set<RunId>()) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items.map((item, position) => projected(item, position))),
      { runId, status: "running", startedAt: at, completedAt: null },
      expanded,
      new Set(),
      at,
    );
  expect(rows([first])).toMatchObject([{ type: "run-fold", label: "Working", workingSince: at }]);
  const afterSteer = rows([first, steer]);
  const header = afterSteer.find((row) => row.type === "run-fold");
  if (header?.type !== "run-fold") throw new Error("Expected a work disclosure");
  expect(header).not.toHaveProperty("workingSince");
  expect(afterSteer.at(-1)).toMatchObject({ type: "run-fold", label: "Working", workingSince: at });
  const expanded = rows([first, steer], new Set([header.runId]));
  expect(expanded.find((row) => row.type === "activity-group")).toMatchObject({
    activities: [{ lifecycleStatus: "completed", workEntry: { toolLifecycleStatus: "completed" } }],
  });
  for (const items of [
    [first, steer, next],
    [first, next],
    [first, steer, next, tool],
  ]) {
    const rendered = rows(items);
    const live = rendered.filter((row) => row.type === "run-fold" && row.workingSince);
    expect(live).toMatchObject([
      items.at(-1)!.type === "reasoning"
        ? { label: "Working" }
        : { currentOperation: "Running a command" },
    ]);
    expect(rendered.some((row) => row.type === "thinking")).toBe(false);
  }
  expect(first.status).toBe("running");
});

it.each(["provider_error", "usage_limit"] as const)(
  "keeps a historical %s failure visible while collapsing preceding routine work",
  (failureClass) => {
    const at = "2026-06-20T00:00:03.000Z";
    const error: OrchestrationV2TurnItem = {
      ...base("failure", at, 2),
      type: "error",
      status: "failed",
      failure: {
        class: failureClass,
        message: "The provider stopped this turn.\nRetry later.",
        code: null,
        retryable: true,
      },
    };
    const command: OrchestrationV2TurnItem = {
      ...base("command", "2026-06-20T00:00:02.000Z", 1),
      type: "command_execution",
      input: "pwd",
      output: "",
      exitCode: 0,
    };
    const sourceFeed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(command, 1),
      projected(error, 2),
    ]);
    const feed = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "completed", startedAt: at, completedAt: at },
      new Set(),
    );
    const whileWorking = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "running", startedAt: at, completedAt: null },
      new Set(),
    );
    for (const entry of feed) {
      expect(whileWorking.find((row) => row.id === entry.id)).toBe(entry);
    }
    expect(feed).toContainEqual(expect.objectContaining({ type: "run-fold", expanded: false }));
    expect(feed.some((entry) => entry.type === "work-toggle")).toBe(false);
    const activities = feed.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem.item.id)).toEqual(["failure"]);
    expect(activities.at(-1)).toMatchObject({
      detail: error.failure.message,
      createdAt: at,
      canExpand: false,
      prominent: true,
    });
  },
);

describe("streamed feed updates", () => {
  const runs = [RunId.make("run-1"), RunId.make("run-2"), RunId.make("run-3")] as const;
  const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
  const item = (id: string, second: number, run: RunId) => ({
    ...base(id, at(second), second),
    runId: run,
  });
  const user = (
    id: string,
    second: number,
    run: RunId,
  ): Extract<OrchestrationV2TurnItem, { type: "user_message" }> => ({
    ...item(id, second, run),
    type: "user_message",
    messageId: MessageId.make(`message-${id}`),
    createdBy: "user",
    creationSource: "mobile",
    inputIntent: "turn_start",
    text: `Prompt ${id}`,
    attachments: [],
  });
  const reply = (id: string, second: number, run: RunId, text = "Done", streaming = false) =>
    ({
      ...item(id, second, run),
      ...(streaming ? { status: "running" as const, completedAt: null } : {}),
      type: "assistant_message",
      messageId: MessageId.make(`message-${id}`),
      text,
      streaming,
    }) satisfies OrchestrationV2TurnItem;
  const shell = (
    id: string,
    second: number,
    run: RunId,
  ): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
    ...item(id, second, run),
    type: "command_execution",
    input: `echo ${id}`,
    output: id,
    exitCode: 0,
  });
  it("streams tagged and untagged commentary between stable work disclosures", () => {
    const [runId] = runs;
    const prompt = projected(user("prompt", 1, runId), 0);
    const workBefore = projected(shell("before", 2, runId), 1);
    const tagged = {
      ...reply("tagged", 3, runId, "Checking the project.", true),
      phase: "commentary" as const,
    };
    const settledTagged = {
      ...tagged,
      text: "Checking the project and its dependencies.",
      streaming: false,
      status: "completed" as const,
      completedAt: DateTime.makeUnsafe(at(4)),
      updatedAt: DateTime.makeUnsafe(at(4)),
    };
    const workBetween = projected(shell("between", 5, runId), 3);
    const untagged = reply("untagged", 6, runId, "The tests exposed an outdated assumption.", true);
    const settledUntagged = {
      ...untagged,
      streaming: false,
      status: "completed" as const,
      completedAt: DateTime.makeUnsafe(at(7)),
      updatedAt: DateTime.makeUnsafe(at(7)),
    };
    const workAfter = projected(shell("after", 8, runId), 5);
    const answer = { ...reply("answer", 9, runId), phase: "final_answer" as const };
    const live = { runId, status: "running" as const, startedAt: at(1), completedAt: null };
    const cache = createThreadFeedCache();
    const present = (
      rows: readonly OrchestrationV2ProjectedTurnItem[],
      settled = false,
      useCache = true,
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(rows, { cache: useCache ? cache : undefined }),
        settled ? { ...live, status: "completed", completedAt: at(9) } : live,
        new Set(),
        new Set(),
        settled ? null : at(1),
        false,
        useCache ? cache : undefined,
      );
    const liveWork = present([prompt, workBefore]);
    expect(liveWork.map(({ type }) => type)).toEqual(["message", "run-fold"]);
    expect(liveWork[1]).toMatchObject({ workingSince: at(1) });

    const taggedStreaming = present([prompt, workBefore, projected(tagged, 2)]);
    expect(taggedStreaming.map(({ type }) => type)).toEqual([
      "message",
      "run-fold",
      "message",
      "run-fold",
    ]);
    expect(taggedStreaming[1]).not.toHaveProperty("workingSince");
    expect(taggedStreaming[3]).toMatchObject({
      id: liveWork[1]?.id,
      quiet: true,
      workingSince: at(1),
    });
    expect(taggedStreaming[2]).toMatchObject({
      message: { text: tagged.text, streaming: true },
    });

    const beforeUntagged = [prompt, workBefore, projected(settledTagged, 2), workBetween];
    const between = present(beforeUntagged);
    expect(between[2]).toMatchObject({
      id: taggedStreaming[2]?.id,
      message: { text: settledTagged.text, streaming: false },
    });
    expect(between.filter((row) => row.type === "run-fold" && row.workingSince)).toHaveLength(1);

    const untaggedStreaming = present([...beforeUntagged, projected(untagged, 4)]);
    expect(untaggedStreaming.at(-1)?.id).toBe(between.at(-1)?.id);
    expect(untaggedStreaming[4]).toMatchObject({
      message: { text: untagged.text, streaming: true },
    });
    expect(untaggedStreaming.some((row) => row.type === "thinking")).toBe(false);

    const finalInput = [
      ...beforeUntagged,
      projected(settledUntagged, 4),
      workAfter,
      projected(answer, 6),
    ];
    const completed = present(finalInput, true);
    expect(completed.map(({ type }) => type)).toEqual([
      "message",
      "run-fold",
      "message",
      "run-fold",
      "message",
      "run-fold",
      "message",
    ]);
    expect(completed[4]?.id).toBe(untaggedStreaming[4]?.id);
    expect(completed.slice(0, 5).map(({ id }) => id)).toEqual(
      untaggedStreaming.slice(0, 5).map(({ id }) => id),
    );
    expect(completed).toEqual(present(finalInput, true, false));
  });

  it("times the whole run when commentary arrives before any tools", () => {
    const [runId] = runs;
    const first = projected(user("timer-prompt", 1, runId), 0);
    const commentary = projected(
      { ...reply("timer-start", 2, runId, "Checking the project."), phase: "commentary" },
      1,
    );
    const command = projected(
      {
        ...shell("timer-command", 5, runId),
        input: "git diff",
        status: "running",
        completedAt: null,
      },
      2,
    );
    const present = (rows: readonly OrchestrationV2ProjectedTurnItem[]) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(rows),
        { runId, status: "running", startedAt: at(1), completedAt: null },
        new Set(),
        new Set(),
        at(1),
      );
    const announced = present([first, commentary]);
    const working = present([first, commentary, command]);
    expect(announced.map(({ type }) => type)).toEqual(["message", "message", "run-fold"]);
    expect(announced[2]).toMatchObject({ workingSince: at(1) });
    expect(working[2]).toMatchObject({
      id: announced[2]?.id,
      currentOperation: "Checking the project.",
      workingSince: at(1),
    });
  });

  it("moves a single live indicator between out-of-order parallel results across a steer", () => {
    const old = [
      projected(user("history", 1, runs[0]), 0),
      projected(shell("earlier", 2, runs[0]), 1),
    ];
    const prompt = projected(user("active", 10, runs[1]), 2);
    const git = projected(
      { ...shell("git", 11, runs[1]), input: "git diff", status: "running", completedAt: null },
      3,
    );
    const update = projected(reply("checkpoint", 12, runs[1], "I found the cause."), 4);
    const steer = projected({ ...user("steer-live", 13, runs[1]), inputIntent: "steer" }, 5);
    const search = projected(
      {
        ...shell("search", 14, runs[1]),
        input: "rg configuration",
        status: "running",
        completedAt: null,
      },
      6,
    );
    const run = {
      runId: runs[1],
      status: "running",
      startedAt: at(10),
      completedAt: null,
    } as const;
    const input = [...old, prompt, git, update, steer];
    const cache = createThreadFeedCache();
    const present = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>, useCache = true) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(items, { cache: useCache ? cache : undefined }),
        run,
        new Set(),
        new Set(),
        at(10),
        false,
        useCache ? cache : undefined,
      );
    const focused = (rows: ReadonlyArray<ThreadFeedEntry>) =>
      rows.filter((row) => row.type === "run-fold" && row.workingSince);
    const initial = present(input);
    const firstFocus = focused(initial);
    expect(firstFocus).toMatchObject([{ currentOperation: "I found the cause." }]);

    const both = [...input, search];
    const concurrent = present(both);
    expect(focused(concurrent)).toMatchObject([
      { id: firstFocus[0]?.id, currentOperation: "I found the cause." },
    ]);

    const settledSearch = projected(
      { ...search.item, status: "completed", completedAt: DateTime.makeUnsafe(at(15)) },
      6,
    );
    const searchFinished = [...input, settledSearch];
    const final = present(searchFinished);
    expect(focused(final)).toMatchObject([
      { id: firstFocus[0]?.id, currentOperation: "I found the cause." },
    ]);
    // The live row stays the block's only disclosure and keeps its key as work settles.
    expect(final.map((row) => row.id)).toEqual(concurrent.map((row) => row.id));
    expect(final.map(({ id, type }) => ({ id, type }))).toEqual(
      present(searchFinished, false).map(({ id, type }) => ({ id, type })),
    );
  });

  it("labels a live test run without mislabeling commands that print help", () => {
    const run = { runId: runs[0], status: "running", startedAt: at(1), completedAt: null } as const;
    const label = (input: string) => {
      const rows = [
        projected(user("test", 1, runs[0]), 0),
        projected(
          { ...shell("command", 2, runs[0]), input, status: "running", completedAt: null },
          1,
        ),
      ];
      const rendered = deriveThreadFeedPresentation(
        buildThreadFeed(rows),
        run,
        new Set(),
        new Set(),
        at(1),
      );
      return rendered.find((row) => row.type === "run-fold");
    };
    expect(label("vp test run suite.test.ts")).toMatchObject({ currentOperation: "Running tests" });
    expect(label("vp test --help")).toMatchObject({ currentOperation: "Running a command" });
    expect(label("find src -delete")).toMatchObject({ currentOperation: "Running a command" });
  });

  it("shows a running read and keeps its eventual failure available on demand", () => {
    const run = { runId: runs[0], status: "running", startedAt: at(1), completedAt: null } as const;
    const reading = { ...shell("explore", 2, runs[0]), input: "cat missing.md" };
    const view = (settled: boolean, expanded = false) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([
          projected(
            {
              ...reading,
              status: settled ? "failed" : "running",
              completedAt: settled ? DateTime.makeUnsafe(at(3)) : null,
              exitCode: settled ? 1 : undefined,
            },
            0,
          ),
        ]),
        settled ? { ...run, status: "completed", completedAt: at(3) } : run,
        expanded ? new Set([runs[0]]) : new Set(),
        new Set(),
        settled ? null : at(1),
      );
    expect(view(false)).toMatchObject([{ currentOperation: "Reading files" }]);
    expect(view(true)).toMatchObject([{ type: "run-fold" }]);
    expect(view(true, true)[1]).toMatchObject({
      activities: [{ status: "failure", projectedItem: { sourceItemId: reading.id } }],
    });
  });

  it("settles two thousand mixed tool calls into one line without losing details", () => {
    const tools = Array.from({ length: 2_000 }, (_, index): OrchestrationV2TurnItem => {
      const nativeId = `work-${index}`;
      switch (index % 4) {
        case 0:
          return shell(nativeId, 2, runs[0]);
        case 1:
          return {
            ...item(nativeId, 2, runs[0]),
            type: "file_search",
            pattern: nativeId,
            results: [],
          };
        case 2:
          return { ...item(nativeId, 2, runs[0]), type: "file_change", fileName: `${nativeId}.ts` };
        default:
          return {
            ...item(nativeId, 2, runs[0]),
            type: "reasoning",
            text: nativeId,
            streaming: false,
          };
      }
    });
    const items = [
      projected(user("large", 1, runs[0]), 0),
      ...tools.map((tool, index) => projected(tool, index + 1)),
      projected(reply("large-final", 3, runs[0]), 2_001),
    ];
    const feed = buildThreadFeed(items);
    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.map((row) => row.type)).toEqual(["message", "run-fold", "message"]);
    const expanded = deriveThreadFeedPresentation(feed, null, new Set([runs[0]]));
    expect(expanded[1]).toMatchObject({ id: collapsed[1]?.id, expanded: true });
    const details = expanded.flatMap((row) =>
      row.type === "activity-group" ? row.activities : [],
    );
    expect(details).toHaveLength(tools.length);
    expect(details[0]?.detail).toBe("echo work-0");
    expect(details.at(-1)?.getCopyText()).toContain("work-1999");
    expect(new Set(expanded.map(({ id }) => id)).size).toBe(expanded.length);
  });

  const requestId = RuntimeRequestId.make("request-color");
  const question = (answered: boolean): OrchestrationV2TurnItem => ({
    ...item("question", 12, runs[1]),
    type: "user_input_request",
    requestId,
    questions: [],
    ...(answered
      ? { questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} } }
      : {}),
  });
  const answer: OrchestrationV2TurnItem = {
    ...user("answer", 40, runs[1]),
    messageId: MessageId.make(`async-answer:${requestId}`),
  };
  const delegation: OrchestrationV2TurnItem = {
    ...item("delegation", 3, runs[0]),
    type: "dynamic_tool",
    toolName: "t3-code.delegate_task",
    input: { task: "Check" },
    output: { taskId: "child" },
  };
  const lateChild: OrchestrationV2TurnItem = {
    ...item("late-child", 30, runs[0]),
    type: "subagent",
    subagentId: NodeId.make("child"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: sourceThreadId,
    prompt: "Check",
    result: "Fine",
  };
  const resumed: OrchestrationV2TurnItem = {
    ...lateChild,
    ...item("resumed", 3, runs[2]),
    subagentId: NodeId.make("resumed"),
    origin: "provider_native",
    childThreadId: null,
  };
  const history: OrchestrationV2TurnItem[] = [
    user("u1", 1, runs[0]),
    shell("s1", 2, runs[0]),
    delegation,
    reply("a1", 4, runs[0]),
    user("u2", 10, runs[1]),
    shell("s2", 11, runs[1]),
    question(false),
    reply("a2", 13, runs[1]),
    user("u3", 20, runs[2]),
    shell("s3", 21, runs[2]),
  ];
  const running = {
    runId: runs[2],
    status: "running" as const,
    startedAt: at(20),
    completedAt: null,
  };
  const settled = { ...running, status: "completed" as const, completedAt: at(50) };
  // A follow-up the server accepted waits under the running turn until a run picks it up.
  const queuedBehindRun: OrchestrationV2TurnItem[] = [
    ...history,
    reply("a3", 22, runs[2], "Working", true),
    shell("s4", 23, runs[2]),
    { ...user("queued", 30, runs[2]), runId: null },
  ];
  // Each step is what one streamed event leaves behind, including the edits
  // that reach back into earlier runs.
  const steps: ReadonlyArray<{
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly latestRun: ThreadFeedLatestRun;
  }> = [
    { items: [...history, reply("a3", 22, runs[2], "W", true)], latestRun: running },
    { items: [...history, reply("a3", 22, runs[2], "Wor", true)], latestRun: running },
    {
      items: [...history, reply("a3", 22, runs[2], "Working", true), shell("s4", 23, runs[2])],
      latestRun: running,
    },
    {
      items: [
        ...history,
        reply("a3", 22, runs[2], "Working", true),
        shell("s4", 23, runs[2]),
        lateChild,
      ],
      latestRun: running,
    },
    {
      items: [
        ...history.map((entry) => (entry.id === "question" ? question(true) : entry)),
        reply("a3", 22, runs[2], "Working", true),
        shell("s4", 23, runs[2]),
        lateChild,
        answer,
      ],
      latestRun: running,
    },
    {
      items: [
        ...history.slice(0, 9),
        shell("inserted", 20, runs[2]),
        ...history.slice(9),
        reply("a3", 22, runs[2], "Working", true),
        shell("s4", 23, runs[2]),
      ],
      latestRun: running,
    },
    {
      items: [...history, reply("a3", 22, runs[2], "Working on it"), shell("s4", 23, runs[2])],
      latestRun: running,
    },
    {
      items: [...history, reply("a3", 22, runs[2], "Working on it"), shell("s4", 23, runs[2])],
      latestRun: settled,
    },
    {
      items: [
        ...history,
        reply("a3", 22, runs[2], "Working on it"),
        shell("s4", 23, runs[2]),
        shell("late-s1", 45, runs[0]),
      ],
      latestRun: settled,
    },
    // The first run's fold above was timed to the late item; dropping it must reach back too.
    {
      items: [...history, reply("a3", 22, runs[2], "Working on it"), shell("s4", 23, runs[2])],
      latestRun: settled,
    },
    // The latest run resumes a subagent from the first run: the item moves to
    // the latest run but keeps its place, so it folds with the first run.
    {
      items: [
        ...history.slice(0, 3),
        resumed,
        ...history.slice(3),
        reply("a3", 22, runs[2], "Working on it"),
        shell("s4", 23, runs[2]),
      ],
      latestRun: running,
    },
    {
      items: [
        ...history.slice(0, 3),
        resumed,
        ...history.slice(3),
        reply("a3", 22, runs[2], "Working on it"),
        shell("s4", 23, runs[2]),
        reply("a4", 24, runs[2], "Still", true),
      ],
      latestRun: running,
    },
    { items: queuedBehindRun, latestRun: running },
    { items: queuedBehindRun, latestRun: running },
  ];
  // Like the projection reducer, an unchanged item at an unchanged position keeps its row.
  const rowsByItem = new Map<
    OrchestrationV2TurnItem,
    Map<number, OrchestrationV2ProjectedTurnItem>
  >();
  const row = (entry: OrchestrationV2TurnItem, position: number) => {
    const byPosition = rowsByItem.get(entry) ?? new Map<number, OrchestrationV2ProjectedTurnItem>();
    rowsByItem.set(entry, byPosition);
    const cached = byPosition.get(position) ?? projected(entry, position);
    byPosition.set(position, cached);
    return cached;
  };
  const present = (
    step: (typeof steps)[number],
    expandedRunIds: ReadonlySet<RunId>,
    cache?: ThreadFeedCache,
  ) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(step.items.map(row), { cache }),
      step.latestRun,
      expandedRunIds,
      new Set(),
      step.latestRun.status === "running" ? at(20) : null,
      false,
      cache,
    );

  it.each([
    { folds: "collapsed", expandedRunIds: new Set<RunId>() },
    { folds: "expanded", expandedRunIds: new Set<RunId>(runs) },
  ])("matches a fresh build after every update with $folds runs", ({ expandedRunIds }) => {
    const cache = createThreadFeedCache();
    const streamed = steps.map((step) => present(step, expandedRunIds, cache));
    const fresh = steps.map((step) => present(step, expandedRunIds));
    // Closures on activities are not part of what a row shows.
    const values = (rows: ReadonlyArray<ThreadFeedEntry>) => JSON.parse(JSON.stringify(rows));
    for (const [index, rows] of streamed.entries()) {
      expect(values(rows), `step ${index}`).toEqual(values(fresh[index]!));
    }
  });

  it("hides a delegation once its child reaches back into the earlier run", () => {
    const showsDelegation = (step: (typeof steps)[number]) =>
      buildThreadFeed(step.items.map(row)).some(
        (entry) =>
          entry.type === "activity-group" &&
          entry.activities.some((activity) => activity.projectedItem.item.id === "delegation"),
      );
    expect(showsDelegation(steps[2]!)).toBe(true);
    expect(showsDelegation(steps[3]!)).toBe(false);
  });
});

it.each([false, true])(
  "keeps approval requests visible and preserves the prompt (preceded by work: %s)",
  (grouped) => {
    const at = "2026-06-20T00:00:02.000Z";
    const prompt = `python3 - <<'PY'\n${"print('approval')\n".repeat(400)}PY`;
    const approval: OrchestrationV2TurnItem = {
      ...base("long-approval", at, 2),
      type: "approval_request",
      status: "waiting",
      completedAt: null,
      requestId: RuntimeRequestId.make("long-approval"),
      requestKind: "command",
      prompt,
    };
    const presented = deriveThreadFeedPresentation(
      buildThreadFeed([
        projected(userMessage(), 0),
        ...(grouped ? [projected(command(), 1)] : []),
        projected(approval, 2),
      ]),
      { runId, status: "running", startedAt: at, completedAt: null },
      new Set(),
      new Set(),
      at,
    );
    const header = presented.find(
      (row) =>
        row.type === "activity-group" &&
        row.activities.some((activity) => activity.projectedItem.item.type === "approval_request"),
    );
    const label =
      header?.type === "work-toggle"
        ? header.summary
        : header?.type === "activity-group"
          ? header.activities[0]?.summary
          : undefined;
    expect(label).toBeDefined();
    expect(label!.length).toBeLessThanOrEqual(203);
    expect(label).toBe("Approval requested");
    expect(label).not.toContain("\n");
    for (const toolCallVisibility of ["hideAll", "zen"] as const) {
      const visible = deriveThreadFeedPresentation(
        buildThreadFeed([projected(command(), 0), projected(approval, 1)]),
        null,
        new Set(),
        new Set(),
        null,
        false,
        undefined,
        { toolCallVisibility, revealedMessageId: null },
      );
      expect(visible).toContainEqual(
        expect.objectContaining({
          type: "activity-group",
          activities: [
            expect.objectContaining({ projectedItem: expect.objectContaining({ item: approval }) }),
          ],
        }),
      );
    }
    const feed = buildThreadFeed([projected(approval, 0)]);
    const activity = feed.flatMap((row) =>
      row.type === "activity-group" ? row.activities : [],
    )[0]!;
    expect(activity.detail).toBe(prompt);
    expect(JSON.parse(activity.getFullDetail()!).item).toMatchObject({ prompt });
    expect(activity.getCopyText()).toContain(prompt);
  },
);

it("uses the command icon and resolves generic command approval prompts from sibling command_execution items", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const nativeRef = {
    driver: ProviderDriverKind.make("antigravity"),
    nativeId: "tool-cmd-1",
    strength: "weak" as const,
  };
  const cmd: OrchestrationV2TurnItem = {
    ...base("cmd-1", at, 1),
    type: "command_execution",
    status: "running",
    completedAt: null,
    nativeItemRef: nativeRef,
    input: "git push origin main",
  };
  const approval: OrchestrationV2TurnItem = {
    ...base("approval-1", at, 2),
    type: "approval_request",
    status: "waiting",
    completedAt: null,
    nativeItemRef: nativeRef,
    requestId: RuntimeRequestId.make("approval-1"),
    requestKind: "command",
    prompt: "Ran command",
  };
  const feed = buildThreadFeed([projected(cmd, 0), projected(approval, 1)]);
  const activity = feed
    .flatMap((row) => (row.type === "activity-group" ? row.activities : []))
    .find((entry) => entry.projectedItem.item.type === "approval_request");
  expect(activity?.icon).toBe("command");
  expect(activity?.detail).toBe("git push origin main");
});

it.each([
  { provider: "antigravity", phase: undefined },
  { provider: "claudeAgent", phase: undefined },
  { provider: "codex", phase: "commentary" },
] as const)(
  "$provider keeps progress inline between compact tool summaries",
  ({ provider, phase }) => {
    const startedAt = "2026-06-20T00:00:01.000Z";
    const firstAt = "2026-06-20T00:00:02.000Z";
    const gitAt = "2026-06-20T00:00:03.000Z";
    const thoughtAt = "2026-06-20T00:00:04.000Z";
    const secondAt = "2026-06-20T00:00:05.000Z";
    const readAt = "2026-06-20T00:00:06.000Z";
    const endAt = "2026-06-20T00:00:07.000Z";
    const driver = ProviderDriverKind.make(provider);
    const publicUpdate = (id: string, at: string, ordinal: number, text: string) => ({
      ...base(id, at, ordinal),
      type: "assistant_message" as const,
      messageId: MessageId.make(id),
      nativeItemRef: { driver, nativeId: id, strength: "weak" as const },
      ...(phase === undefined ? {} : { phase }),
      text,
      streaming: false,
    });
    const first = publicUpdate("checking", firstAt, 1, "I’m checking the repository status.");
    const thought = {
      ...base("thought", thoughtAt, 3),
      type: "reasoning" as const,
      nativeItemRef: { driver, nativeId: "thought", strength: "weak" as const },
      text: "Considering whether to invoke another capability.",
      streaming: false,
    };
    const second = publicUpdate("reading", secondAt, 4, "I found the README and will check it.");
    const runningUpdate = {
      ...second,
      status: "running" as const,
      completedAt: null,
      text: "I found the README",
      streaming: true,
    };
    const git = { ...command(gitAt), input: "git status" };
    const runningGit = { ...git, status: "running" as const, completedAt: null };
    const read = {
      ...command(readAt),
      id: TurnItemId.make("read"),
      ordinal: 5,
      input: "cat README.md",
    };
    const answer = { ...assistantMessage(endAt), ordinal: 6 };
    const present = (
      items: ReadonlyArray<OrchestrationV2TurnItem>,
      ended = false,
      expanded: ReadonlySet<RunId> = new Set(),
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(items.map((item, index) => projected(item, index))),
        {
          runId,
          status: ended ? "completed" : "running",
          startedAt,
          completedAt: ended ? endAt : null,
        },
        expanded,
        undefined,
        ended ? null : startedAt,
      );
    const prompt = userMessage(startedAt);
    const working = present([prompt, first, runningGit, thought]);
    expect(working.at(-1)).toMatchObject({
      type: "run-fold",
      currentOperation: "Considering whether to invoke another capability.",
    });
    const streaming = present([prompt, first, git, thought, runningUpdate]);
    expect(streaming.map((row) => row.type)).toEqual([
      "message",
      "message",
      "run-fold",
      "message",
      "run-fold",
    ]);
    expect(streaming.at(-2)).toMatchObject({
      message: { text: runningUpdate.text, streaming: true },
    });
    expect(streaming.at(-1)).toMatchObject({ type: "run-fold", quiet: true });

    const settledItems = [prompt, first, git, thought, second, read, answer];
    const reopened = present(settledItems, true);
    expect(reopened.map((row) => row.type)).toEqual([
      "message",
      "message",
      "run-fold",
      "message",
      "run-fold",
      "message",
    ]);
    expect(reopened[2]).toMatchObject({ label: expect.stringMatching(/^Worked/u) });
    expect(reopened[3]?.id).toBe(streaming.at(-2)?.id);
    expect(reopened[4]).toMatchObject({ label: expect.stringMatching(/^Worked/u) });
    const expanded = present(settledItems, true, new Set([runId]));
    // Thoughts sit in the expanded detail, in order with the work they led to.
    expect(expanded.map((row) => row.type)).toEqual([
      "message",
      "message",
      "run-fold",
      "activity-group",
      "activity-group",
      "message",
      "run-fold",
      "message",
    ]);
    expect(expanded.filter((row) => row.type === "message").map((row) => row.id)).toEqual(
      reopened.filter((row) => row.type === "message").map((row) => row.id),
    );
  },
);

it("keeps provider reasoning behind disclosure while preserving its detail", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const text = "Considering the pending approval\n".repeat(100);
  const thought: OrchestrationV2TurnItem = {
    ...base("long-thought", at, 1),
    type: "reasoning",
    status: "running",
    completedAt: null,
    text,
    streaming: true,
  };
  const feed = buildThreadFeed([projected(userMessage(), 0), projected(thought, 1)]);
  const rows = deriveThreadFeedPresentation(
    feed,
    { runId, status: "running", startedAt: at, completedAt: null },
    new Set(),
    new Set(),
    at,
  );
  expect(rows.map((row) => row.type)).toEqual(["message", "run-fold"]);
  // A streaming thought's finished headline names the live row; its body stays in the detail.
  expect(rows[1]).toMatchObject({
    label: "Working",
    workingSince: at,
    currentOperation: "Considering the pending approval",
  });
  const expanded = deriveThreadFeedPresentation(
    feed,
    { runId, status: "running", startedAt: at, completedAt: null },
    new Set([runId]),
    new Set(),
    at,
  );
  const activity = expanded.flatMap((row) =>
    row.type === "activity-group" ? row.activities : [],
  )[0]!;
  expect(activity.detail).toBe(text);
  expect(JSON.parse(activity.getFullDetail()!).item).toMatchObject({ text });
  expect(activity.getCopyText()).toContain(text);
});

it("marks a terminal failed run when only its failed command explains the outcome", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const endedAt = "2026-06-20T00:00:05.000Z";
  const failedCommand = { ...command(endedAt), status: "failed" as const, exitCode: 1 };
  const feed = buildThreadFeed([projected(userMessage(startedAt), 0), projected(failedCommand, 1)]);
  const rows = (status: "failed" | "completed") =>
    deriveThreadFeedPresentation(
      feed,
      { runId, status, startedAt, completedAt: endedAt },
      new Set(),
    );
  expect(rows("failed").find((row) => row.type === "run-fold")).toMatchObject({
    type: "run-fold",
    label: "Failed",
    failed: true,
  });
  expect(rows("completed").find((row) => row.type === "run-fold")).not.toHaveProperty("failed");
  expect(rows("failed").some((row) => row.type === "activity-group")).toBe(false);
});

it("marks interrupted run-fold labels when closed by a run_interrupt_result or stopped latestRun", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const commandAt = "2026-06-20T00:00:05.000Z";
  const interruptAt = "2026-06-20T00:00:06.000Z";
  const interruptItem: OrchestrationV2TurnItem = {
    ...base("interrupt-result", interruptAt, 2),
    type: "run_interrupt_result",
    status: "interrupted",
    message: "Stopped by user",
  };
  const withInterruptResult = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(startedAt), 0),
      projected(command(commandAt), 1),
      projected(interruptItem, 2),
    ]),
    { runId, status: "interrupted", startedAt, completedAt: interruptAt },
    new Set(),
  );
  const foldWithResult = withInterruptResult.find((row) => row.type === "run-fold");
  expect(foldWithResult).toMatchObject({
    type: "run-fold",
    interrupted: true,
    label: "You stopped after 4s",
  });

  const withoutDuration = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(startedAt), 0),
      projected(command(startedAt), 1),
      projected(
        {
          ...base("interrupt-result", startedAt, 2),
          type: "run_interrupt_result",
          status: "interrupted",
          message: "Stopped by user",
        },
        2,
      ),
    ]),
    { runId, status: "interrupted", startedAt, completedAt: startedAt },
    new Set(),
  );
  expect(withoutDuration.find((row) => row.type === "run-fold")).toMatchObject({
    type: "run-fold",
    interrupted: true,
    label: "You stopped this response",
  });

  const cancelledLatestRun = deriveThreadFeedPresentation(
    buildThreadFeed([projected(userMessage(startedAt), 0), projected(command(commandAt), 1)]),
    { runId, status: "cancelled", startedAt, completedAt: commandAt },
    new Set(),
  );
  expect(cancelledLatestRun.find((row) => row.type === "run-fold")).toMatchObject({
    type: "run-fold",
    interrupted: true,
    label: "You stopped after 4s",
  });
});

it("labels reasoning-only settled blocks by thinking time and ignores blank thoughts", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const thoughtAt = "2026-06-20T00:00:02.000Z";
  const endAt = "2026-06-20T00:00:03.000Z";
  const thought: OrchestrationV2TurnItem = {
    ...base("thought-only", thoughtAt, 1),
    type: "reasoning",
    text: "Checking the scroll container padding first.",
    streaming: false,
  };
  const blankThought: OrchestrationV2TurnItem = {
    ...base("blank-thought", thoughtAt, 1),
    type: "reasoning",
    text: "   \n  ",
    streaming: false,
  };
  const settledRun = {
    runId,
    status: "completed" as const,
    startedAt,
    completedAt: endAt,
  };
  const thoughtOnly = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(startedAt), 0),
      projected(thought, 1),
      projected(assistantMessage(endAt), 2),
    ]),
    settledRun,
    new Set(),
  );
  expect(thoughtOnly.map((row) => row.type)).toEqual(["message", "run-fold", "message"]);
  expect(thoughtOnly[1]).toMatchObject({
    type: "run-fold",
    label: expect.stringMatching(/^Thought for /u),
  });

  const blankWithTool = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(startedAt), 0),
      projected(blankThought, 1),
      projected(command(thoughtAt), 2),
      projected(assistantMessage(endAt), 3),
    ]),
    settledRun,
    new Set(),
  );
  expect(blankWithTool.map((row) => row.type)).toEqual(["message", "run-fold", "message"]);
});

it("keeps thoughts in order with tool details while live, keeps detail row keys across settle, and drops blank reasoning", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const thoughtAt = "2026-06-20T00:00:02.000Z";
  const commandAt = "2026-06-20T00:00:03.000Z";
  const replyAt = "2026-06-20T00:00:04.000Z";
  const thought: OrchestrationV2TurnItem = {
    ...base("live-thought", thoughtAt, 1),
    type: "reasoning",
    text: "Checking the scroll container padding first.",
    streaming: false,
  };
  const blankThought: OrchestrationV2TurnItem = {
    ...base("blank-mixed-thought", thoughtAt, 2),
    type: "reasoning",
    text: "  \n\t ",
    streaming: false,
  };
  const runningCommand: OrchestrationV2TurnItem = {
    ...command(commandAt),
    ordinal: 3,
    status: "running",
    completedAt: null,
  };
  const settledCommand: OrchestrationV2TurnItem = {
    ...command(commandAt),
    ordinal: 3,
  };
  const streamingReply: OrchestrationV2TurnItem = {
    ...assistantMessage(replyAt),
    ordinal: 4,
    status: "running",
    completedAt: null,
    streaming: true,
    text: "Fixed the padding.",
  };
  const runningRun = {
    runId,
    status: "running" as const,
    startedAt,
    completedAt: null,
  };

  const thoughtOnlyLiveRows = deriveThreadFeedPresentation(
    buildThreadFeed([projected(userMessage(startedAt), 0), projected(thought, 1)]),
    runningRun,
    new Set([runId]),
    new Set(),
    startedAt,
  );
  const thoughtDetailId = thoughtOnlyLiveRows.find((row) => row.type === "activity-group")?.id;
  expect(thoughtDetailId).toBe(`work-detail:local:thread-1:${thought.id}`);

  const liveRows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(startedAt), 0),
      projected(thought, 1),
      projected(blankThought, 2),
      projected(runningCommand, 3),
    ]),
    runningRun,
    new Set([runId]),
    new Set(),
    startedAt,
  );
  expect(liveRows.map((row) => row.type)).toEqual([
    "message",
    "run-fold",
    "activity-group",
    "activity-group",
  ]);
  expect(liveRows[1]).toMatchObject({ workingSince: startedAt, expanded: true });
  expect(liveRows[2]).toMatchObject({
    type: "activity-group",
    id: thoughtDetailId,
  });
  expect(liveRows[3]).toMatchObject({
    type: "activity-group",
    id: `work-detail:local:thread-1:${runningCommand.id}`,
  });

  const replyingRows = deriveThreadFeedPresentation(
    buildThreadFeed([
      projected(userMessage(startedAt), 0),
      projected(thought, 1),
      projected(blankThought, 2),
      projected(settledCommand, 3),
      projected(streamingReply, 4),
    ]),
    runningRun,
    new Set([runId]),
    new Set(),
    startedAt,
  );
  expect(replyingRows.map((row) => row.type)).toEqual([
    "message",
    "run-fold",
    "activity-group",
    "activity-group",
    "message",
    "run-fold",
  ]);
  expect(replyingRows.at(-1)).toMatchObject({ type: "run-fold", quiet: true });
  expect(replyingRows[2]?.id).toBe(thoughtDetailId);
  expect(replyingRows[3]?.id).toBe(`work-detail:local:thread-1:${settledCommand.id}`);
  expect(
    replyingRows.some((row) => row.id === `work-detail:local:thread-1:${blankThought.id}`),
  ).toBe(false);
});

// regression: Antigravity reports tools already finished, so nothing is ever "running" to name.
it("names the live row from the running plan step, then the agent's latest thought, then the latest finished step", () => {
  const startedAt = "2026-06-20T00:00:01.000Z";
  const run = { runId, status: "running" as const, startedAt, completedAt: null };
  const thought: OrchestrationV2TurnItem = {
    ...base("thought", "2026-06-20T00:00:02.000Z", 1),
    type: "reasoning",
    text: "**Mapping the drawer layout**\nThe sidebar rows need larger type.",
    streaming: false,
  };
  const ran = { ...command("2026-06-20T00:00:03.000Z"), id: TurnItemId.make("ran"), ordinal: 2 };
  const plan: OrchestrationV2TurnItem = {
    ...base("plan", "2026-06-20T00:00:02.000Z", 3),
    type: "todo_list",
    status: "running",
    completedAt: null,
    planId: PlanId.make("plan-1"),
    steps: [
      { id: "one", text: "Add the default model", status: "completed" },
      { id: "two", text: "Enlarge the phone drawer", status: "running" },
    ],
  };
  const live = (
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    planStep: ReturnType<typeof runningPlanStep>,
  ) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items.map((item, index) => projected(item, index))),
      run,
      new Set(),
      new Set(),
      startedAt,
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, activePlanStep: planStep },
    ).findLast((row) => row.type === "run-fold");

  const turn = [userMessage(startedAt), thought, ran];
  expect(runningPlanStep([plan].map((item, index) => projected(item, index)))).toEqual({
    runId,
    text: "Enlarge the phone drawer",
  });
  expect(live(turn, runningPlanStep([projected(plan, 0)]))).toMatchObject({
    workingSince: startedAt,
    currentOperation: "Enlarge the phone drawer",
  });
  // The thought outlives the commands it led to.
  expect(live(turn, null)).toMatchObject({ currentOperation: "Mapping the drawer layout" });
  expect(live([userMessage(startedAt), ran, thought], null)).toMatchObject({
    currentOperation: "Mapping the drawer layout",
  });
  // Without a thought, finished work is named in plain language, never by its program.
  expect(live([userMessage(startedAt), ran], null)).toMatchObject({
    currentOperation: "Ran a command",
  });
  // A plan from another run never names this run's work.
  expect(live(turn, { runId: RunId.make("run-0"), text: "Old step" })).toMatchObject({
    currentOperation: "Mapping the drawer layout",
  });
  // Claude marks the list item completed and tracks progress only on its steps.
  expect(runningPlanStep([projected({ ...plan, status: "completed" }, 0)])).toEqual({
    runId,
    text: "Enlarge the phone drawer",
  });
  const finished = plan.steps.map((step) => ({ ...step, status: "completed" as const }));
  expect(runningPlanStep([projected({ ...plan, steps: finished }, 0)])).toBeNull();
  // The same step stays the same value, so the feed is not re-presented on every render.
  expect(runningPlanStep([projected(plan, 0)])).toBe(runningPlanStep([projected(plan, 0)]));

  // A thought headline that is only markdown punctuation is skipped, not shown as an empty label.
  const bareHeadline: OrchestrationV2TurnItem = {
    ...thought,
    id: TurnItemId.make("bare"),
    ordinal: 3,
    text: "**\nStill reading.",
  };
  expect(live([...turn, bareHeadline], null)).toMatchObject({
    currentOperation: "Mapping the drawer layout",
  });

  // Once the turn is stopped, no live row stays behind, even with a plan step still open.
  const stopped = deriveThreadFeedPresentation(
    buildThreadFeed(turn.map((item, index) => projected(item, index))),
    { ...run, status: "interrupted", completedAt: "2026-06-20T00:00:04.000Z", turnEnded: true },
    new Set(),
    new Set(),
    null,
    false,
    undefined,
    {
      toolCallVisibility: "showAll",
      revealedMessageId: null,
      activePlanStep: runningPlanStep([projected(plan, 0)]),
    },
  );
  expect(stopped.some((row) => row.type === "run-fold" && row.workingSince)).toBe(false);
});

describe("plain-language turn summaries", () => {
  it.each([
    [
      "codex",
      "**Checking inset scroll behavior**\n\nI need to see how the feed pads.",
      true,
      "Checking inset scroll behavior",
    ],
    [
      "claudeAgent",
      "I should start by checking the git status. Let me look at the branch.",
      true,
      "I should start by checking the git status.",
    ],
    [
      "antigravity",
      "Reviewing the drawer layout to confirm the row spacing matches the sidebar",
      true,
      "Reviewing the drawer layout to confirm the row spacing matches the sidebar",
    ],
    ["a streaming first sentence", "I should start by checking", false, undefined],
    ["a streaming headline", "**Checking the feed**\nI need", false, "Checking the feed"],
    [
      "markdown in a progress note",
      "I'll update [the drawer](https://example.com) in `PhoneWorkspaceDrawer`.",
      true,
      "I'll update the drawer in PhoneWorkspaceDrawer.",
    ],
  ])("takes the intent from %s", (_name, text, complete, expected) => {
    expect(intentHeadline(text, complete)).toBe(expected);
  });

  it("names a running tool in plain language and shortens read paths", () => {
    const startedAt = "2026-06-20T00:00:01.000Z";
    const path = "/Users/dev/project/apps/mobile/src/features/threads/ThreadFeed.tsx";
    const read: OrchestrationV2TurnItem = {
      ...base("antigravity-read", "2026-06-20T00:00:02.000Z", 1),
      type: "dynamic_tool",
      title: `Read ${path}`,
      toolName: "Read",
      input: { Path: path, path },
    };
    const running = { ...read, status: "running" as const, completedAt: null };
    const rows = (item: OrchestrationV2TurnItem, expanded: boolean) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([projected(userMessage(startedAt), 0), projected(item, 1)]),
        { runId, status: "running", startedAt, completedAt: null },
        expanded ? new Set([runId]) : new Set(),
        new Set(),
        startedAt,
      );
    expect(rows(running, false).at(-1)).toMatchObject({ currentOperation: "Reading files" });
    const detail = rows(read, true).find((row) => row.type === "activity-group");
    const entry = detail?.type === "activity-group" ? detail.activities[0]?.workEntry : undefined;
    expect(entry && workEntryRowLabel(entry, true)).not.toContain("/Users/");
  });

  it("summarizes settled work by time and the files it changed", () => {
    const startedAt = "2026-06-20T00:00:01.000Z";
    const editAt = "2026-06-20T00:06:01.000Z";
    const edit = (id: string, path: string, ordinal: number): OrchestrationV2TurnItem => ({
      ...base(id, editAt, ordinal),
      type: "file_change",
      fileName: path,
      changes: [{ operation: "update", path }],
    });
    const rows = deriveThreadFeedPresentation(
      buildThreadFeed([
        projected(userMessage(startedAt), 0),
        projected(command("2026-06-20T00:00:30.000Z"), 1),
        projected(edit("edit-a", "src/a.ts", 2), 2),
        projected(edit("edit-a-again", "src/a.ts", 3), 3),
        projected(edit("edit-b", "src/b.ts", 4), 4),
        projected({ ...assistantMessage(editAt), ordinal: 5 }, 5),
      ]),
      { runId, status: "completed", startedAt, completedAt: editAt },
      new Set(),
    );
    expect(rows.find((row) => row.type === "run-fold")).toMatchObject({
      label: "Worked for 6m 0s · changed 2 files",
    });
  });
});

describe("background work notification rows", () => {
  const longTitle =
    "Fix Halo usage limits full-screen modal and stop chat scroll bounce on short phones";
  const notificationRow = (
    source: Extract<OrchestrationV2TurnItem, { type: "notification" }>["source"],
    outcome: Extract<OrchestrationV2TurnItem, { type: "notification" }>["outcome"],
    summary: string,
  ) => {
    const item: OrchestrationV2TurnItem = {
      ...base("wake", "2026-06-20T00:00:02.000Z", 1),
      type: "notification",
      source,
      outcome,
      summary,
    };
    const activity = buildThreadFeed([projected(item, 0)]).flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    )[0];
    return { summary: activity?.summary, icon: activity?.icon };
  };
  const delegated = { kind: "delegated_task" as const, taskIds: [NodeId.make("task-1")] };
  const subagent = { kind: "subagent" as const };

  it.each([
    ["completed", "finished", `Delegated task finished · ${longTitle}`, "check"],
    ["unknown", "finished", `Delegated task finished · ${longTitle}`, "check"],
    ["failed", "failed", `Delegated task failed · ${longTitle}`, "alert"],
    ["cancelled", "stopped", `Delegated task stopped · ${longTitle}`, "stop"],
  ] as const)("leads a %s delegated task with its outcome", (outcome, verb, summary, icon) => {
    expect(notificationRow(delegated, outcome, `Delegated task "${longTitle}" ${verb}`)).toEqual({
      summary,
      icon,
    });
  });

  it("leads an untitled delegated task with its outcome", () => {
    expect(notificationRow(delegated, "completed", "Delegated task finished")).toEqual({
      summary: "Delegated task finished",
      icon: "check",
    });
    expect(notificationRow(delegated, "failed", "Delegated task failed").summary).toBe(
      "Delegated task failed",
    );
    expect(notificationRow(delegated, "cancelled", "Delegated task stopped").summary).toBe(
      "Delegated task stopped",
    );
  });

  it("names the model that ran a single delegated task", () => {
    const item = (summary: string, taskIds = delegated.taskIds): OrchestrationV2TurnItem => ({
      ...base("wake", "2026-06-20T00:00:02.000Z", 1),
      type: "notification",
      source: { kind: "delegated_task", taskIds },
      outcome: "completed",
      summary,
    });
    const format = (summary: string, taskIds = delegated.taskIds) =>
      formatDelegatedTaskModelSummary(item(summary, taskIds), "Opus 5.5", m);
    expect(format('Delegated task "Review" finished')).toBe("Opus 5.5 task finished · Review");
    expect(format('Delegated task "Review" failed')).toBe("Opus 5.5 task failed · Review");
    expect(format('Delegated task "Review" stopped')).toBe("Opus 5.5 task stopped · Review");
    expect(format("Delegated task finished")).toBe("Opus 5.5 task finished");
    expect(format("2 delegated tasks finished: Alpha, Beta")).toBeNull();
    expect(
      format('Delegated task "Review" finished', [NodeId.make("a"), NodeId.make("b")]),
    ).toBeNull();
  });

  it("keeps a title that holds quotes whole", () => {
    expect(
      notificationRow(delegated, "completed", 'Delegated task "Rename "foo" to "bar"" finished')
        .summary,
    ).toBe('Delegated task finished · Rename "foo" to "bar"');
  });

  it("leaves summaries that already lead with the outcome as sent", () => {
    expect(
      notificationRow(delegated, "completed", "2 delegated tasks finished: Alpha, Beta"),
    ).toEqual({ summary: "2 delegated tasks finished: Alpha, Beta", icon: "check" });
    expect(
      notificationRow(delegated, "failed", "2 of 3 delegated tasks failed: Alpha, Beta"),
    ).toEqual({ summary: "2 of 3 delegated tasks failed: Alpha, Beta", icon: "alert" });
  });

  it("keeps a delegated task question as sent with a work icon", () => {
    expect(
      notificationRow(delegated, "updated", 'Delegated task "Research the sources" has a question'),
    ).toEqual({ summary: 'Delegated task "Research the sources" has a question', icon: "hammer" });
  });

  it.each([
    ["completed", "finished", `Subagent finished · ${longTitle}`, "check"],
    ["failed", "failed", `Subagent failed · ${longTitle}`, "alert"],
    ["cancelled", "was stopped", `Subagent stopped · ${longTitle}`, "stop"],
  ] as const)("leads a %s subagent with its outcome", (outcome, verb, summary, icon) => {
    expect(notificationRow(subagent, outcome, `Subagent "${longTitle}" ${verb}`)).toEqual({
      summary,
      icon,
    });
  });

  it("leaves multi-subagent summaries as sent", () => {
    expect(
      notificationRow(subagent, "completed", 'Subagent "Agent A" and subagent "Agent B" finished'),
    ).toEqual({
      summary: 'Subagent "Agent A" and subagent "Agent B" finished',
      icon: "check",
    });
    expect(
      notificationRow(
        subagent,
        "failed",
        'Subagent "Agent A" finished and subagent "Agent B" failed',
      ),
    ).toEqual({
      summary: 'Subagent "Agent A" finished and subagent "Agent B" failed',
      icon: "alert",
    });
    expect(
      notificationRow(
        subagent,
        "completed",
        'Subagent "Agent A", subagent "Agent B" and subagent "Agent C" finished',
      ),
    ).toEqual({
      summary: 'Subagent "Agent A", subagent "Agent B" and subagent "Agent C" finished',
      icon: "check",
    });
    expect(
      notificationRow(
        subagent,
        "cancelled",
        'Subagent "Agent A" and subagent "Agent B" were stopped',
      ),
    ).toEqual({
      summary: 'Subagent "Agent A" and subagent "Agent B" were stopped',
      icon: "stop",
    });
  });

  it("leaves other notification kinds as sent", () => {
    expect(
      notificationRow({ kind: "command" }, "completed", 'Command "Sleep 60 seconds" finished'),
    ).toEqual({ summary: 'Command "Sleep 60 seconds" finished', icon: "command" });
    expect(
      notificationRow({ kind: "background_task" }, "completed", "Background task finished"),
    ).toEqual({ summary: "Background task finished", icon: "zap" });
  });
});
