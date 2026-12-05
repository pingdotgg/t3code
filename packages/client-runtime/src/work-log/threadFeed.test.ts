import {
  MessageId,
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
import { summarizeToolGroup } from "./presentation.ts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadFeed,
  workEntryRowLabel,
  threadFeedCompactionLabels,
  createThreadFeedCache,
  deriveThreadFeedPresentation,
  messageFoldRunId,
  threadFeedEntryMatchesSource,
  type ThreadFeedCache,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "./threadFeed.ts";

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
  expect(rows.find((entry) => entry.id === "run-fold:run-2")).toMatchObject({
    label: "Worked for 3s",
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
    expect(fold).toMatchObject({ label: "Worked for 1s", createdAt: "2026-06-20T00:00:02.000Z" });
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
        buildThreadFeed(rows, cache ? { cache } : {}).flatMap((entry) =>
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
    expect(workEntryRowLabel(activity.workEntry)).toBe("src/a.ts +2 more");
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
    expect(presented.find((entry) => entry.type === "activity-group")).toMatchObject({
      activities: [{ live: true, groupStandIn: { label: "Running command" } }],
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

  it("names the fold that hides a progress message, with or without a run", () => {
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
      expect(ids(new Set())).not.toContain("message-middle");
      expect(ids(new Set([foldRunId!]))).toContain("message-middle");
    }
    expect(
      messageFoldRunId(buildThreadFeed([projected(userMessage(), 0)]), "message-user", []),
    ).toBe(null);
  });

  it("folds progress messages while keeping the final assistant answer visible", () => {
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
      "run-fold:run-1",
      "message-assistant",
    ]);
    expect(collapsed[1]).toMatchObject({
      type: "run-fold",
      createdAt: "2026-06-20T00:00:01.500Z",
      label: "Worked for 2s",
    });

    const expanded = deriveThreadFeedPresentation(feed, latestRun, new Set([runId]));
    expect(expanded.map((entry) => entry.type)).toEqual([
      "message",
      "run-fold",
      "message",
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
    expect(
      deriveThreadFeedPresentation(deferredFeed, running, new Set([disclosure.runId])).some(
        (entry) => entry.type === "activity-group",
      ),
    ).toBe(true);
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

  // regression: #21393 show plans and fold settled progress notes
  it("folds progress even when a response has no tool calls", () => {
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
      "run-fold:run-1",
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
    expect(presentedIds(subagent)).toEqual(["message-user", "run-fold:run-1", "message-final"]);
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
      "message-final",
    ]);
  });

  it("collapses multi-run wake chains in normal and zen modes and reveals nested messages step by step", () => {
    const r1 = RunId.make("run-1");
    const r2 = RunId.make("run-2");
    const r3 = RunId.make("run-3");
    const feed = buildThreadFeed([
      projected({ ...userMessage("2026-06-20T00:00:00.000Z"), runId: r1 }, 0),
      projected(
        { ...command("2026-06-20T00:00:05.000Z"), id: TurnItemId.make("cmd-1"), runId: r1 },
        1,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("item-mid-1"),
          messageId: MessageId.make("msg-mid-1"),
          runId: r1,
          text: "Checking the diff before delegating.",
        },
        2,
      ),
      projected(
        {
          ...command("2026-06-20T00:00:12.000Z"),
          id: TurnItemId.make("cmd-1b"),
          runId: r1,
        },
        3,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:15.000Z"),
          id: TurnItemId.make("item-park-1"),
          messageId: MessageId.make("msg-park-1"),
          runId: r1,
          text: "Waiting on Fable 5.2.",
        },
        4,
      ),
      projected(
        {
          ...base("notif-2", "2026-06-20T00:01:00.000Z", 5),
          runId: r2,
          type: "notification",
          source: { kind: "delegated_task", taskIds: [] },
          outcome: "completed",
          summary: 'Delegated task "Fable check" finished',
        },
        5,
      ),
      projected(
        { ...command("2026-06-20T00:01:10.000Z"), id: TurnItemId.make("cmd-2"), runId: r2 },
        6,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:02:05.000Z"),
          id: TurnItemId.make("item-final-2"),
          messageId: MessageId.make("msg-final-2"),
          runId: r2,
          text: "### Ready to merge\n\n- **PR:** #47146\n- **CI:** all 38 checks green.",
        },
        7,
      ),
      projected(
        {
          ...base("notif-cmd-3", "2026-06-20T02:02:05.000Z", 8),
          runId: r3,
          type: "notification",
          source: { kind: "command" },
          outcome: "cancelled",
          summary: 'Command "dev server" stopped',
        },
        8,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T02:02:08.000Z"),
          id: TurnItemId.make("item-timeout-3"),
          messageId: MessageId.make("msg-timeout-3"),
          runId: r3,
          text: "The dev server hit its 2-hour background limit and stopped. Both ports are free and the branch is unchanged.",
        },
        9,
      ),
    ]);

    const spanRunId = RunId.make("span:run-2");
    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.map((entry) => entry.id)).toEqual([
      "message-user",
      `run-fold:${spanRunId}`,
      "msg-final-2",
      "local:thread-1:notif-cmd-3",
      "msg-timeout-3",
    ]);
    expect(collapsed[1]).toMatchObject({
      type: "run-fold",
      runId: spanRunId,
      label: "Worked for 2m 5s · 2 steps",
      expanded: false,
    });

    // Jumping to a message inside an inner run fold opens the span first, then the run fold.
    expect(messageFoldRunId(feed, "msg-mid-1", collapsed)).toBe(spanRunId);
    const spanExpanded = deriveThreadFeedPresentation(feed, null, new Set([spanRunId]));
    expect(spanExpanded.map((entry) => entry.id)).toContain("run-fold:run-1");
    expect(spanExpanded.map((entry) => entry.id)).toContain("msg-park-1");
    expect(spanExpanded.map((entry) => entry.id)).not.toContain("msg-mid-1");
    expect(messageFoldRunId(feed, "msg-mid-1", spanExpanded)).toBe(r1);

    const zen = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "zen", revealedMessageId: null },
    );
    expect(zen.map((entry) => entry.id)).toEqual([
      "message-user",
      "msg-final-2",
      "local:thread-1:notif-cmd-3",
      "msg-timeout-3",
    ]);

    // Incremental cache stays identical to a fresh build when a wake run streams and settles.
    const cache = createThreadFeedCache();
    const prefix = feed.slice(0, 5);
    const runningRun = {
      runId: r2,
      status: "running" as const,
      startedAt: "2026-06-20T00:01:00.000Z",
      completedAt: null,
    };
    deriveThreadFeedPresentation(prefix, null, new Set(), new Set(), null, false, cache);
    const liveFeed = feed.slice(0, 7);
    const liveCached = deriveThreadFeedPresentation(
      liveFeed,
      runningRun,
      new Set(),
      new Set(),
      "2026-06-20T00:00:00.000Z",
      false,
      cache,
    );
    const liveFresh = deriveThreadFeedPresentation(
      liveFeed,
      runningRun,
      new Set(),
      new Set(),
      "2026-06-20T00:00:00.000Z",
      false,
    );
    expect(liveCached.map((entry) => entry.id)).toEqual(liveFresh.map((entry) => entry.id));
    const settledCached = deriveThreadFeedPresentation(
      feed,
      null,
      new Set(),
      new Set(),
      null,
      false,
      cache,
    );
    expect(settledCached.map((entry) => entry.id)).toEqual(collapsed.map((entry) => entry.id));
  });

  it("keeps a steer-split run's earlier inner toggle accessible while the later span stays closed", () => {
    const r1 = RunId.make("steer-run-1");
    const r2 = RunId.make("steer-run-2");
    const r3 = RunId.make("steer-run-3");
    const feed = buildThreadFeed([
      projected({ ...userMessage("2026-06-20T00:00:00.000Z"), runId: r1 }, 0),
      projected(
        { ...command("2026-06-20T00:00:05.000Z"), id: TurnItemId.make("w1"), runId: r1 },
        1,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("a1"),
          messageId: MessageId.make("msg-a1"),
          runId: r1,
          text: "Waiting on step 2.",
        },
        2,
      ),
      projected(
        {
          ...base("n2", "2026-06-20T00:00:20.000Z", 3),
          runId: r2,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Monitor wake 2",
        },
        3,
      ),
      projected(
        { ...command("2026-06-20T00:00:25.000Z"), id: TurnItemId.make("w2a"), runId: r2 },
        4,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:30.000Z"),
          id: TurnItemId.make("a2a"),
          messageId: MessageId.make("msg-a2a"),
          runId: r2,
          text: "Pre-steer answer.",
        },
        5,
      ),
      projected(
        {
          ...userMessage("2026-06-20T00:00:35.000Z"),
          id: TurnItemId.make("steer-1"),
          messageId: MessageId.make("steer-1"),
          runId: r2,
          text: "Actually keep checking",
          inputIntent: "steer",
        },
        6,
      ),
      projected(
        { ...command("2026-06-20T00:00:40.000Z"), id: TurnItemId.make("w2b"), runId: r2 },
        7,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:45.000Z"),
          id: TurnItemId.make("a2b"),
          messageId: MessageId.make("msg-a2b"),
          runId: r2,
          text: "Waiting on step 3.",
        },
        8,
      ),
      projected(
        {
          ...base("n3", "2026-06-20T00:00:50.000Z", 9),
          runId: r3,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Monitor wake 3",
        },
        9,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:55.000Z"),
          id: TurnItemId.make("a3"),
          messageId: MessageId.make("msg-a3"),
          runId: r3,
          text: "Post-steer final answer.",
        },
        10,
      ),
    ]);

    const preSteerSpanId = RunId.make(`span:${r2}:steer:steer-1`);
    const rows = deriveThreadFeedPresentation(feed, null, new Set([preSteerSpanId]));
    const ids = rows.map((entry) => entry.id);
    expect(ids).toContain(`run-fold:${r2}`);
    expect(ids).toContain(`run-fold:span:${r3}`);
    expect(ids).not.toContain(`run-fold:${r2}:steer:steer-1`);
  });

  it("uses the actual collapsed span key when jumping past an unhandled wake before a steer", () => {
    const r1 = RunId.make("jump-run-1");
    const r2 = RunId.make("jump-run-2");
    const r3 = RunId.make("jump-run-3");
    const feed = buildThreadFeed([
      projected({ ...userMessage("2026-06-20T00:00:00.000Z"), runId: r1 }, 0),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:04.000Z"),
          id: TurnItemId.make("mid-1"),
          messageId: MessageId.make("msg-mid-1"),
          runId: r1,
          text: "Intermediate finding.",
        },
        1,
      ),
      projected(
        { ...command("2026-06-20T00:00:06.000Z"), id: TurnItemId.make("w1"), runId: r1 },
        2,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("a1"),
          messageId: MessageId.make("msg-a1"),
          runId: r1,
          text: "Waiting on worker.",
        },
        3,
      ),
      projected(
        {
          ...base("n2", "2026-06-20T00:00:20.000Z", 4),
          runId: r2,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Monitor wake 2",
        },
        4,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:30.000Z"),
          id: TurnItemId.make("a2"),
          messageId: MessageId.make("msg-a2"),
          runId: r2,
          text: "Pre-steer answer.",
        },
        5,
      ),
      projected(
        {
          ...base("n3-unhandled", "2026-06-20T00:00:32.000Z", 6),
          runId: r3,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Unhandled wake before steer",
        },
        6,
      ),
      projected(
        {
          ...userMessage("2026-06-20T00:00:35.000Z"),
          id: TurnItemId.make("steer-1"),
          messageId: MessageId.make("steer-1"),
          runId: r2,
          text: "Change direction",
          inputIntent: "steer",
        },
        7,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:45.000Z"),
          id: TurnItemId.make("a2b"),
          messageId: MessageId.make("msg-a2b"),
          runId: r2,
          text: "Post-steer answer.",
        },
        8,
      ),
    ]);

    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    const expectedSpanKey = RunId.make(`span:${r2}:steer:steer-1`);
    expect(messageFoldRunId(feed, "msg-mid-1", collapsed)).toBe(expectedSpanKey);
    const spanExpanded = deriveThreadFeedPresentation(feed, null, new Set([expectedSpanKey]));
    expect(messageFoldRunId(feed, "msg-mid-1", spanExpanded)).toBe(r1);
  });

  it("keeps a no-phase report visible when trailing commentary closes a span, and keeps cached row hidden IDs immutable", () => {
    const r1 = RunId.make("commentary-r1");
    const r2 = RunId.make("commentary-r2");
    const baseItems = [
      projected({ ...userMessage("2026-06-20T00:00:00.000Z"), runId: r1 }, 0),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("a1"),
          messageId: MessageId.make("msg-a1"),
          runId: r1,
          text: "Waiting on worker.",
        },
        1,
      ),
      projected(
        {
          ...base("n2", "2026-06-20T00:00:20.000Z", 2),
          runId: r2,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Worker done",
        },
        2,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:30.000Z"),
          id: TurnItemId.make("report-2"),
          messageId: MessageId.make("msg-report-2"),
          runId: r2,
          text: "Short no-phase report.",
        },
        3,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:35.000Z"),
          id: TurnItemId.make("commentary-2"),
          messageId: MessageId.make("msg-commentary-2"),
          runId: r2,
          phase: "commentary",
          text: "Cleaning up background resources.",
        },
        4,
      ),
    ];
    const feed1 = buildThreadFeed(baseItems);
    const collapsed1 = deriveThreadFeedPresentation(feed1, null, new Set());
    expect(collapsed1.map((entry) => entry.id)).toEqual([
      "message-user",
      `run-fold:span:${r2}`,
      "msg-report-2",
    ]);

    // Replacing a hidden message in a newer presentation sharing the same anchor must not
    // overwrite the earlier presentation's fold row hidden-ID lookup.
    const withMid = (midId: string, msgId: string) => [
      ...baseItems.slice(0, 2),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:15.000Z"),
          id: TurnItemId.make(midId),
          messageId: MessageId.make(msgId),
          runId: r1,
          text: "Still waiting.",
        },
        2,
      ),
      ...baseItems.slice(2).map((item, idx) => ({ ...item, position: idx + 3 })),
    ];
    const feedOld = buildThreadFeed(withMid("mid-old", "msg-mid-old"));
    const collapsedOld = deriveThreadFeedPresentation(feedOld, null, new Set());
    const feedNew = [
      feedOld[0]!,
      feedOld[1]!,
      ...buildThreadFeed(withMid("mid-new", "msg-mid-new")).slice(2),
    ];
    const collapsedNew = deriveThreadFeedPresentation(feedNew, null, new Set());
    expect(collapsedNew[1]).not.toBe(collapsedOld[1]);
    expect(messageFoldRunId(feedOld, "msg-mid-old", collapsedOld)).toBe(RunId.make(`span:${r2}`));
    expect(messageFoldRunId(feedNew, "msg-mid-new", collapsedNew)).toBe(RunId.make(`span:${r2}`));
  });

  it("keeps post-stop-hook tool work folded when a command notice splits a continuing run out of a closed span", () => {
    const r1 = RunId.make("hook-run-1");
    const r2 = RunId.make("hook-run-2");
    const feed = buildThreadFeed([
      projected({ ...userMessage("2026-06-20T00:00:00.000Z"), runId: r1 }, 0),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("a1"),
          messageId: MessageId.make("msg-a1"),
          runId: r1,
          text: "Waiting on worker.",
        },
        1,
      ),
      projected(
        {
          ...base("n2", "2026-06-20T00:00:20.000Z", 2),
          runId: r2,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Worker finished",
        },
        2,
      ),
      projected(
        { ...command("2026-06-20T00:00:25.000Z"), id: TurnItemId.make("w2a"), runId: r2 },
        3,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:30.000Z"),
          id: TurnItemId.make("a2a"),
          messageId: MessageId.make("msg-a2a"),
          runId: r2,
          text: "Pre-hook summary.",
        },
        4,
      ),
      projected(
        {
          ...base("stop-hook", "2026-06-20T00:00:35.000Z", 5),
          runId: r2,
          type: "notification",
          source: { kind: "command" },
          outcome: "completed",
          summary: "Stop hook requested follow-up",
        },
        5,
      ),
      projected(
        { ...command("2026-06-20T00:00:40.000Z"), id: TurnItemId.make("w2b"), runId: r2 },
        6,
      ),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:45.000Z"),
          id: TurnItemId.make("a2b"),
          messageId: MessageId.make("msg-a2b"),
          runId: r2,
          text: "Post-hook reply.",
        },
        7,
      ),
    ]);

    const collapsed = deriveThreadFeedPresentation(feed, null, new Set());
    expect(collapsed.map((entry) => entry.id)).toEqual([
      "message-user",
      `run-fold:span:${r2}`,
      "msg-a2a",
      "local:thread-1:stop-hook",
      `run-fold:${r2}`,
      "msg-a2b",
    ]);

    const expandedPostHook = deriveThreadFeedPresentation(feed, null, new Set([r2]));
    expect(expandedPostHook.map((entry) => entry.id)).toEqual([
      "message-user",
      `run-fold:span:${r2}`,
      "msg-a2a",
      "local:thread-1:stop-hook",
      `run-fold:${r2}`,
      "work-toggle:work-group:local:thread-1:w2b",
      "msg-a2b",
    ]);
  });

  it("includes trailing tool completion time and latestRun.completedAt in span fold duration", () => {
    const r1 = RunId.make("dur-run-1");
    const r2 = RunId.make("dur-run-2");
    const feed = buildThreadFeed([
      projected({ ...userMessage("2026-06-20T00:00:00.000Z"), runId: r1 }, 0),
      projected(
        {
          ...assistantMessage("2026-06-20T00:00:10.000Z"),
          id: TurnItemId.make("a1"),
          messageId: MessageId.make("msg-a1"),
          runId: r1,
          text: "Running background check.",
        },
        1,
      ),
      projected(
        {
          ...base("n2", "2026-06-20T00:00:20.000Z", 2),
          runId: r2,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Check wake",
        },
        2,
      ),
      projected(
        {
          ...command("2026-06-20T00:00:25.000Z"),
          id: TurnItemId.make("long-tool"),
          runId: r2,
          completedAt: DateTime.makeUnsafe("2026-06-20T00:01:10.000Z"),
        },
        3,
      ),
    ]);

    const fromTool = deriveThreadFeedPresentation(feed, null, new Set());
    expect(fromTool[1]).toMatchObject({
      type: "run-fold",
      runId: RunId.make(`span:${r2}`),
      label: "Worked for 1m 10s · 2 steps",
    });

    const fromLatestRun = deriveThreadFeedPresentation(
      feed,
      {
        runId: r2,
        status: "completed",
        startedAt: "2026-06-20T00:00:20.000Z",
        completedAt: "2026-06-20T00:01:25.000Z",
      },
      new Set(),
    );
    expect(fromLatestRun[1]).toMatchObject({
      type: "run-fold",
      runId: RunId.make(`span:${r2}`),
      label: "Worked for 1m 25s · 2 steps",
    });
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
    ).toEqual(["message-user", "run-fold", "message-steer", "run-fold", "message-assistant"]);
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

  it("keeps a settled run's still-running subagents visible while its other work folds", () => {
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
    const present = (children: ReadonlyArray<OrchestrationV2TurnItem>) =>
      deriveThreadFeedPresentation(
        buildThreadFeed([
          projected(userMessage(), 0),
          projected(command("2026-06-20T00:00:02.000Z"), 1),
          ...children.map((child, index) => projected(child, index + 2)),
          projected(assistantMessage("2026-06-20T00:00:05.000Z"), 5),
        ]),
        latestRun,
        new Set(),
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
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
      "assistant:resume-answer",
    ]);
    const launchFold = settled.find((entry) => entry.type === "run-fold");
    if (launchFold?.type !== "run-fold") throw new Error("Expected the launch fold");
    expect(
      shape(deriveThreadFeedPresentation(feed(false), null, new Set([launchFold.runId]))),
    ).toEqual([
      "user:launch",
      "fold:Worked for 8s",
      "activity-group",
      "assistant:launch-answer",
      "user:resume",
      "fold:Worked for 8s",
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
      "fold:Worked for 8s",
      "assistant:launch-answer",
      "user:resume",
      "fold:Working",
      "activity-group",
    ]);
    // The live timer row becomes the settled fold in place.
    expect(working[4]?.id).toBe(settled[4]?.id);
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
    ).toEqual(["user", "run-fold", "assistant"]);
    expect(
      presented({
        ...base("wake", "2026-06-20T00:01:00.000Z", 4),
        type: "notification",
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "Background task finished",
      }),
    ).toEqual(["user", "run-fold", "assistant"]);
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
    expect(presented.find((entry) => entry.type === "activity-group")).toMatchObject({
      id: "live-activity-row",
      activities: [{ live: true, groupStandIn: { label: "Running vp" } }],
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
    const thinkingLabel = (rows: ReadonlyArray<ThreadFeedEntry>) => {
      const row = rows.find((entry) => entry.type === "thinking");
      return row?.type === "thinking" ? row.label : undefined;
    };
    expect(
      thinkingLabel(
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
      thinkingLabel(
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

  it("does not show Thinking once the provider turn has ended or its reply is streaming", () => {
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
    ).toEqual(["run-fold"]);
    const streamingReply = buildThreadFeed([
      projected(userMessage(), 0),
      projected({ ...assistantMessage(), streaming: true }, 1),
    ]);
    expect(
      deriveThreadFeedPresentation(streamingReply, run, new Set(), new Set(), startedAt).map(
        (row) => row.type,
      ),
    ).toEqual(["message", "run-fold", "message"]);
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
              : row.id,
      );

    const turn = [user, step, passed, failed, final];
    expect(rows(turn, "hideSuccessful")).toEqual(["user", "fold", "step", "failed", "final"]);
    expect(rows(turn, "hideAll")).toEqual(["user", "fold", "step", "final"]);
    expect(rows(turn, "zen")).toEqual(["user", "final"]);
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
      ).toBe(phase === "final_answer");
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
    expect(rows(turn, "zen", { ...running, turnEnded: true })).toEqual(["user", "final"]);
    const nextRun = { ...running, runId: RunId.make("run-2") };
    const followUp = { ...say("follow-up", 6, true), runId: nextRun.runId };
    expect(rows([...turn, followUp], "zen", nextRun)).toEqual([
      "user",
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

  it("keeps each turn's fold between its own prompt and answer", () => {
    const feed = buildThreadFeed(items.map((entry, index) => projected(entry, index)));
    const presented = deriveThreadFeedPresentation(
      feed,
      { runId: run2, status: "completed", startedAt: at(30), completedAt: at(41) },
      new Set(),
    );
    expect(presented.map((entry) => entry.id)).toEqual([
      "prompt-1",
      `run-fold:${runId}`,
      "answer-1",
      "prompt-2",
      `run-fold:${run2}`,
      "closing-2",
    ]);

    // While the run works, its fold row already holds that slot with a live timer.
    const live = deriveThreadFeedPresentation(
      feed,
      { runId: run2, status: "running", startedAt: at(30), completedAt: null },
      new Set(),
      new Set(),
      at(30),
    );
    expect(live.slice(3, 6).map((entry) => entry.id)).toEqual([
      "prompt-2",
      `run-fold:${run2}`,
      expect.not.stringMatching(/^run-fold:/),
    ]);
    expect(live[4]).toMatchObject({ workingSince: at(30) });
    expect(live.filter((entry) => entry.type === "run-fold")).toHaveLength(2);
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

it("stops stranded thinking after a steer and follows the next thought or tool", () => {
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
  const rows = (items: ReadonlyArray<OrchestrationV2TurnItem>, expanded = new Set<string>()) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items.map((item, position) => projected(item, position))),
      { runId, status: "running", startedAt: at, completedAt: null },
      new Set(),
      expanded,
      at,
    );
  expect(rows([first]).find((row) => row.type === "work-toggle")).toMatchObject({
    summary: "Thinking",
    thought: "first-thought",
    live: true,
    shimmer: true,
  });
  const afterSteer = rows([first, steer]);
  expect(afterSteer.find((row) => row.type === "work-toggle")).toMatchObject({
    live: false,
    shimmer: false,
  });
  expect(afterSteer.at(-1)?.type).toBe("thinking");
  const header = afterSteer.find((row) => row.type === "work-toggle");
  if (header?.type !== "work-toggle") throw new Error("Expected thought toggle");
  const expanded = rows([first, steer], new Set([header.groupId]));
  expect(expanded.find((row) => row.type === "work-toggle")).toMatchObject({ summary: "Thought" });
  expect(expanded.find((row) => row.type === "activity-group")).toMatchObject({
    activities: [{ lifecycleStatus: "completed", workEntry: { toolLifecycleStatus: "completed" } }],
  });
  for (const items of [
    [first, steer, next],
    [first, next],
    [first, steer, next, tool],
  ]) {
    const live = rows(items).filter((row) => row.type === "work-toggle" && row.shimmer);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject(
      items.at(-1)!.type === "reasoning"
        ? { summary: "Thinking", thought: "next-thought" }
        : { summary: "Running vp" },
    );
  }
  expect(first.status).toBe("running");
});

it.each(["provider_error", "usage_limit"] as const)(
  "keeps a historical %s failure and preceding work visible without disclosures",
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
    expect(feed.some((entry) => entry.type === "run-fold" || entry.type === "work-toggle")).toBe(
      false,
    );
    const activities = feed.flatMap((entry) =>
      entry.type === "activity-group" ? entry.activities : [],
    );
    expect(activities.map((activity) => activity.projectedItem.item.id)).toEqual([
      "command",
      "failure",
    ]);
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
  const shell = (id: string, second: number, run: RunId): OrchestrationV2TurnItem => ({
    ...item(id, second, run),
    type: "command_execution",
    input: `echo ${id}`,
    output: id,
    exitCode: 0,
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
      buildThreadFeed(step.items.map(row), cache ? { cache } : {}),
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
  "caps live approval headers while preserving the prompt (grouped: %s)",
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
    const header = presented.find((row) =>
      grouped ? row.type === "work-toggle" : row.type === "activity-group",
    );
    const label =
      header?.type === "work-toggle"
        ? header.summary
        : header?.type === "activity-group"
          ? header.activities[0]?.groupStandIn?.label
          : undefined;
    expect(label).toBeDefined();
    expect(label!.length).toBeLessThanOrEqual(203);
    expect(label).toMatch(/^python3 - <<'PY' print/);
    expect(label).not.toContain("\n");
    const feed = buildThreadFeed([projected(approval, 0)]);
    const activity = feed.flatMap((row) =>
      row.type === "activity-group" ? row.activities : [],
    )[0]!;
    expect(activity.detail).toBe(prompt);
    expect(JSON.parse(activity.getFullDetail()!).item).toMatchObject({ prompt });
    expect(activity.getCopyText()).toContain(prompt);
  },
);

it("caps live thought previews while preserving reasoning detail", () => {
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
  const header = rows.find((row) => row.type === "work-toggle");
  expect(header).toMatchObject({ summary: "Thinking", live: true });
  expect(header?.thought).toMatch(/^Considering the pending approval/);
  expect(header?.thought).not.toContain("\n");
  expect(header!.thought!.length).toBeLessThanOrEqual(203);
  const activity = feed.flatMap((row) => (row.type === "activity-group" ? row.activities : []))[0]!;
  expect(activity.detail).toBe(text);
  expect(JSON.parse(activity.getFullDetail()!).item).toMatchObject({ text });
  expect(activity.getCopyText()).toContain(text);
});
