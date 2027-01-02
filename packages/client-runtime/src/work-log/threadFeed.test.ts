import {
  CheckpointId,
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RunAttemptId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RunAttempt,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { v2Projection } from "../state/orchestrationV2TestFixtures.ts";
import { mergeOlderHistoryIntoProjection } from "../state/threadHistoryMerge.ts";
import { summarizeToolGroup } from "./presentation.ts";
import { threadMessageJumpStep } from "../threadMessageJump.ts";
import { getQuestionAnswerHistory } from "./userInput.ts";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildThreadFeed,
  createWorkRowCopyCoordinator,
  formatItemCopyText,
  formatLiveThoughtPreview,
  resolveWorkRowCopyText,
  workEntryRowLabel,
  threadFeedCompactionLabels,
  createThreadFeedCache,
  feedReplyIsInProgress,
  deriveThreadFeedPresentation,
  runFoldAgentsLink,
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

it("finds text an agent sent with send_to_user by its item id", () => {
  const item: OrchestrationV2TurnItem = {
    ...base("sent-draft", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__send_to_user",
    input: {},
    output: { sentMessage: "Draft plan" },
  };
  const feed = buildThreadFeed([projected(item, 0)]);
  expect(feed).toMatchObject([{ type: "sent-message", itemId: item.id, text: "Draft plan" }]);
  expect(feed.some((entry) => threadFeedEntryMatchesSource(entry, item.id))).toBe(true);
});

it("finds a cited HTML preview by its tool item id", () => {
  const item: OrchestrationV2TurnItem = {
    ...base("chart", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    input: {},
    output: { htmlRender: { attachmentId: "report", title: "Chart", height: 240 } },
  };
  const feed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(command(), 1),
    projected(item, 2),
    projected(assistantMessage(), 3),
  ]);
  expect(feed.some((entry) => threadFeedEntryMatchesSource(entry, item.id))).toBe(true);

  const step = (sourceId: string) =>
    threadMessageJumpStep({
      sourceId,
      feed,
      presented: deriveThreadFeedPresentation(feed, null, new Set()),
      latestRun: null,
      display: { toolCallVisibility: "showAll" },
    });
  expect(step(item.id)).toMatchObject({ _tag: "show", entry: { itemId: item.id } });
  expect(step("not-loaded")).toEqual({ _tag: "load" });
  const early = {
    ...assistantMessage(),
    id: TurnItemId.make("early"),
    messageId: MessageId.make("early"),
  };
  const longFeed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(early, 1),
    projected(command(), 2),
    projected(assistantMessage(), 3),
  ]);
  expect(
    threadMessageJumpStep({
      sourceId: "early",
      feed: longFeed,
      presented: deriveThreadFeedPresentation(longFeed, null, new Set()),
      latestRun: null,
      display: { toolCallVisibility: "showAll" },
    }),
  ).toMatchObject({ _tag: "unfold", fold: { runId } });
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

it("formats compaction token counts in the feed locale", () => {
  const compaction = projected(
    {
      ...base("compaction", "2026-06-20T00:00:02.000Z", 1),
      type: "compaction",
      driver: ProviderDriverKind.make("claude"),
      status: "completed",
      beforeTokenCount: 45_600,
      afterTokenCount: 12_500,
    },
    0,
  );
  const [entry] = buildThreadFeed([compaction], { locale: "de" });

  expect(entry?.type === "activity-group" ? entry.activities[0]?.summary : null).toBe(
    "Context compacted 45,6K → 12,5K tokens",
  );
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
    label: "You stopped after 3s",
  });
  expect(rows.find((entry) => entry.id === "run-fold:run-2")).toMatchObject({
    label: "Worked for 3s",
  });
});

it("folds settled subagent wakes into the response that launched them", () => {
  const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
  const inRun = (run: string, item: OrchestrationV2TurnItem) => ({
    ...item,
    runId: RunId.make(run),
  });
  const reply = (id: string, run: string, second: number, ordinal: number) =>
    inRun(run, {
      ...assistantMessage(at(second)),
      ...base(id, at(second), ordinal),
      messageId: MessageId.make(id),
    });
  const wake = (id: string, run: string, second: number, ordinal: number) =>
    inRun(run, {
      ...base(id, at(second), ordinal),
      type: "notification",
      source: { kind: "delegated_task", taskIds: [NodeId.make(id)] },
      outcome: "completed",
      summary: "Subagent finished",
    });
  const feedFor = (intervening: OrchestrationV2TurnItem[] = []) =>
    buildThreadFeed(
      [
        userMessage(at(1)),
        command(at(2)),
        ...["wake-a", "wake-b"].map((id, index): OrchestrationV2TurnItem => ({
          ...base(`child-${id}`, at(2), index + 2),
          type: "subagent",
          subagentId: NodeId.make(id),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          childThreadId: ThreadId.make(`thread-${id}`),
          prompt: id,
          result: null,
        })),
        reply("launched", "run-1", 3, 4),
        wake("wake-a", "wake-a", 10, 5),
        inRun("wake-a", {
          ...base("command-notice", at(10), 6),
          type: "notification",
          source: { kind: "command" },
          outcome: "completed",
          summary: "Command finished",
        }),
        reply("ack-a", "wake-a", 11, 7),
        ...intervening,
        wake("wake-b", "wake-b", 20, 10),
        reply("final", "wake-b", 21, 11),
      ].map((item, index) => projected(item, index)),
    );
  const feed = feedFor();
  const latestRun = (status: "running" | "completed") => ({
    runId: RunId.make("wake-b"),
    status,
    startedAt: at(20),
    completedAt: status === "completed" ? at(21) : null,
  });
  const rowIds = (status: "running" | "completed", expanded: ReadonlySet<RunId> = new Set()) =>
    deriveThreadFeedPresentation(
      feed,
      latestRun(status),
      expanded,
      new Set(),
      status === "running" ? at(20) : null,
    ).map((entry) => entry.id);

  const settled = rowIds("completed");
  expect(settled.filter((id) => id.startsWith("run-fold:"))).toEqual(["run-fold:run-1"]);
  expect(settled.some((id) => id.includes("final"))).toBe(true);
  expect(settled.some((id) => id.includes("command-notice"))).toBe(true);
  for (const hidden of ["launched", "ack-a", "item-command", "wake-a", "wake-b"]) {
    expect(settled.some((id) => id.includes(hidden))).toBe(false);
  }
  expect(
    deriveThreadFeedPresentation(feed, latestRun("completed"), new Set()).find(
      (entry) => entry.id === "run-fold:run-1",
    ),
  ).toMatchObject({ label: "Worked for 4s" });
  // Expanded, the fold shows every row it hid.
  const expanded = rowIds("completed", new Set([runId]));
  for (const shown of ["launched", "ack-a", "wake-a", "wake-b", "final"]) {
    expect(expanded.some((id) => id.includes(shown))).toBe(true);
  }
  // The wake still answering keeps its own rows until it settles.
  const running = rowIds("running");
  expect(running.some((id) => id.includes("wake-b"))).toBe(true);
  expect(running.some((id) => id.includes("launched"))).toBe(false);
  expect(running.some((id) => id.includes("ack-a"))).toBe(true);

  const separated = feedFor([
    inRun("other", {
      ...userMessage(at(12)),
      ...base("question", at(12), 8),
      messageId: MessageId.make("question"),
    }),
    reply("unrelated", "other", 13, 9),
  ]);
  const rows = deriveThreadFeedPresentation(separated, latestRun("completed"), new Set());
  expect(rows.some((row) => row.id.includes("unrelated"))).toBe(true);
  expect(rows.some((row) => row.id.includes("final"))).toBe(true);

  // With the Labs toggle on, pull request updates join too, and only replaced ones fold.
  const watched = feedFor([
    inRun("watch", {
      ...base("watch-notice", at(12), 8),
      type: "notification",
      source: { kind: "monitor" },
      outcome: "updated",
      summary: "#1: new comments",
    }),
    reply("watch-update", "watch", 13, 9),
  ]);
  const shown = (foldBackgroundUpdates: boolean) =>
    deriveThreadFeedPresentation(
      watched,
      latestRun("completed"),
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility: "showAll", revealedMessageId: null, foldBackgroundUpdates },
    ).map((entry) => entry.id);
  const has = (ids: string[], id: string) => ids.some((entry) => entry.includes(id));
  expect(has(shown(false), "watch-update")).toBe(true);
  expect(has(shown(true), "launched")).toBe(true);
  expect(has(shown(true), "final")).toBe(true);
  for (const hidden of ["ack-a", "watch-notice", "watch-update"]) {
    expect(has(shown(true), hidden)).toBe(false);
  }
});

it("keeps a long answer visible when a delegated task wakes the run after it", () => {
  const at = (second: number) => `2026-06-20T00:00:${String(second).padStart(2, "0")}.000Z`;
  const inRun = (run: string, item: OrchestrationV2TurnItem) => ({
    ...item,
    runId: RunId.make(run),
  });
  const reply = (id: string, run: string, second: number, ordinal: number, text: string) =>
    inRun(run, {
      ...assistantMessage(at(second)),
      ...base(id, at(second), ordinal),
      messageId: MessageId.make(id),
      text,
    });
  const work = (id: string, second: number, ordinal: number) =>
    inRun("wake", { ...command(at(second)), ...base(id, at(second), ordinal) });
  const feed = buildThreadFeed(
    [
      userMessage(at(1)),
      command(at(2)),
      {
        ...base("child-review", at(2), 2),
        type: "subagent",
        subagentId: NodeId.make("review"),
        origin: "app_owned",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: ThreadId.make("thread-review"),
        prompt: "review",
        result: null,
      } satisfies OrchestrationV2TurnItem,
      reply(
        "summary",
        "run-1",
        3,
        3,
        "### What changes for US tenants\n\n- Calling hours now have a default window.\n- Launches refuse to start without a valid timezone.\n- Sports drops the old regional copy.",
      ),
      inRun("wake", {
        ...base("review-done", at(10), 4),
        type: "notification",
        source: { kind: "delegated_task", taskIds: [NodeId.make("review")] },
        outcome: "completed",
        summary: "Subagent finished",
      }),
      work("check-size", 11, 5),
      work("read-logs", 12, 6),
      reply("status", "wake", 13, 7, "The review approved the PR. Checking the test logs now."),
    ].map((item, index) => projected(item, index)),
  );
  const idsAfter = (latestRun: ThreadFeedLatestRun) =>
    deriveThreadFeedPresentation(feed, latestRun, new Set()).map((entry) => entry.id);
  const ids = idsAfter({
    runId: RunId.make("wake"),
    status: "completed",
    startedAt: at(10),
    completedAt: at(13),
  });
  expect(ids.filter((id) => id.startsWith("run-fold:"))).toEqual([
    "run-fold:run-1",
    "run-fold:wake",
  ]);
  expect(ids[ids.indexOf("run-fold:wake") - 1]).toContain("review-done");
  expect(ids.some((id) => id.includes("summary"))).toBe(true);
  expect(ids.some((id) => id.includes("status"))).toBe(true);
  expect(ids.some((id) => id.includes("read-logs"))).toBe(false);
  const launching = {
    runId: RunId.make("run-1"),
    status: "running",
    startedAt: at(1),
    completedAt: null,
  } as const;
  expect(idsAfter(launching)).toContain("run-fold:wake");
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

it("collapses adjacent non-failed compaction rows in the same run", () => {
  const compact = (id: string, ordinal: number, status: "completed" | "running" | "failed") =>
    projected(
      {
        ...base(id, "2026-06-20T00:00:03.000Z", ordinal),
        type: "compaction" as const,
        driver: ProviderDriverKind.make("claude"),
        status,
      },
      ordinal,
    );
  const run = {
    runId,
    status: "running" as const,
    startedAt: "2026-06-20T00:00:01.000Z",
    completedAt: null,
  };
  const statuses = (items: Parameters<typeof buildThreadFeed>[0], zen = false) =>
    deriveThreadFeedPresentation(
      buildThreadFeed([projected(userMessage(), 0), ...items]),
      run,
      new Set(),
      new Set(),
      run.startedAt,
      false,
      undefined,
      zen ? { toolCallVisibility: "zen", revealedMessageId: null } : undefined,
    ).flatMap((entry) =>
      entry.type === "activity-group"
        ? entry.activities.flatMap(({ projectedItem: { item } }) =>
            item.type === "compaction" ? [item.status] : [],
          )
        : [],
    );

  expect(statuses([compact("c1", 1, "completed"), compact("c2", 2, "running")])).toEqual([
    "running",
  ]);
  expect(
    statuses(
      [compact("c1", 1, "completed"), projected(command(), 2), compact("c2", 3, "running")],
      true,
    ),
  ).toEqual(["running"]);
  expect(statuses([compact("c1", 1, "failed"), compact("c2", 2, "running")])).toEqual([
    "failed",
    "running",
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

  it("counts a failed turn's retries once a newer run follows it", () => {
    const later = RunId.make("run-2");
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(command(), 1),
      projected(
        {
          ...base("retry-failure", "2026-06-20T00:00:03.000Z", 2),
          type: "error",
          status: "failed",
          completedAt: DateTime.makeUnsafe("2026-06-20T00:02:06.000Z"),
          failure: {
            class: "provider_error",
            message: "Service unavailable",
            code: null,
            retryable: false,
          },
          retry: { attempt: 3, maxAttempts: null, retryDelayMs: null },
        },
        2,
      ),
      projected({ ...assistantMessage("2026-06-20T00:05:00.000Z"), runId: later }, 3),
    ]);
    const fold = deriveThreadFeedPresentation(feed, null, new Set()).find(
      (entry) => entry.id === "run-fold:run-1",
    );
    expect(fold).toMatchObject({ label: "Worked for 2m 5s" });
  });

  it("keeps async answers in question history instead of user bubbles", () => {
    const requestId = RuntimeRequestId.make("question");
    const answer = { requestId, answers: { color: "", sizes: [] }, attachmentsByQuestionId: {} };
    const question: OrchestrationV2TurnItem = {
      ...base("question", "2026-06-20T00:00:01.000Z", 0),
      type: "user_input_request",
      requestId,
      questions: [
        {
          id: "color",
          header: "Color",
          question: "Which color?",
          options: [{ label: "Submit empty value", description: "Use the default", value: "" }],
        },
        { id: "sizes", header: "Sizes", question: "Which sizes?", options: [], multiSelect: true },
      ],
      questionAnswer: answer,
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
    expect(getQuestionAnswerHistory(answer, question.questions).preview).toBe(
      "Submit empty value · None selected",
    );
    const copied = "Which color?\nSubmit empty value\n\nWhich sizes?\nNone selected";
    expect(formatItemCopyText(projected(question, 0), question)).toBe(copied);
    expect(feed[0]?.type === "activity-group" && feed[0].activities[0]?.getCopyText()).toBe(copied);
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

  it("labels a lone finished command without its shell wrapper", () => {
    const item: OrchestrationV2TurnItem = {
      ...base("wrapped-command", "2026-06-20T00:00:02.000Z", 1),
      type: "command_execution",
      input: `/bin/zsh -lc "echo ${"x".repeat(240)}"`,
      output: "",
      exitCode: 0,
    };
    const presented = deriveThreadFeedPresentation(
      buildThreadFeed([projected(userMessage(), 0), projected(item, 1)]),
      null,
      new Set([runId]),
    );
    expect(presented.find((entry) => entry.type === "activity-group")).toMatchObject({
      activities: [{ groupStandIn: { label: `echo ${"x".repeat(195)}...` } }],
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

  it("moves a cached row to its attempt when the row's node arrives after it", () => {
    const rootNodeId = NodeId.make("root");
    const nodeId = NodeId.make("late");
    const attempts = [{ id: RunAttemptId.make("attempt-1"), runId, rootNodeId }] as ReadonlyArray<
      Partial<OrchestrationV2RunAttempt>
    > as ReadonlyArray<OrchestrationV2RunAttempt>;
    const node = (id: NodeId, status: "running" | "completed") =>
      ({ id, rootNodeId, parentNodeId: null, status }) as OrchestrationV2ExecutionNode;
    const rows = [
      projected(userMessage(), 0),
      projected({ ...command(), nodeId }, 1),
      projected(assistantMessage(), 2),
    ];
    const cache = createThreadFeedCache();
    const attemptOf = (nodes: ReadonlyArray<OrchestrationV2ExecutionNode>) =>
      buildThreadFeed(rows, { attempts, nodes, cache }).flatMap((entry) =>
        entry.type === "activity-group" ? entry.activities.map((item) => item.attemptId) : [],
      );
    expect(attemptOf([node(rootNodeId, "running")])).toEqual([null]);
    const arrived = [node(rootNodeId, "running"), node(nodeId, "running")];
    expect(attemptOf(arrived)).toEqual(["attempt-1"]);
    // A tool that only starts or ends leaves the feed as it was.
    const feed = buildThreadFeed(rows, { attempts, nodes: arrived, cache });
    const ended = [node(rootNodeId, "completed"), node(nodeId, "completed")];
    expect(buildThreadFeed(rows, { attempts, nodes: ended, cache })).toBe(feed);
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

  it("labels a retry row by its attempt and outcome instead of its stale message", () => {
    const message = "You've used today's free messages.";
    const activityFor = (status: "running" | "completed") =>
      buildThreadFeed([
        projected(
          {
            ...base("item-retry", "2026-06-20T00:00:03.000Z", 2),
            type: "error",
            status,
            title: status === "running" ? "Provider retry" : "Provider recovered",
            failure: { class: "usage_limit", message, code: null, retryable: true },
            retry: { attempt: 2, maxAttempts: null, retryDelayMs: 3_600_000 },
          },
          0,
        ),
      ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []))[0]!;

    const running = activityFor("running");
    expect(workEntryRowLabel(running.workEntry)).toBe("Retrying provider (2)");
    expect(workEntryRowLabel(running.workEntry, true)).toBe(
      `${message} Waiting 3600s before retry.`,
    );
    const recovered = activityFor("completed");
    expect(workEntryRowLabel(recovered.workEntry)).toBe("Provider recovered (2 retries)");
  });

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

    // A steer before any output splits nothing, and the time before it still counts.
    const earlySteer = buildThreadFeed(
      [userMessage(), steer, after, assistantMessage("2026-06-20T00:00:09.000Z")].map(
        (item, position) => projected(item, position),
      ),
    );
    expect(
      deriveThreadFeedPresentation(earlySteer, null, new Set()).flatMap((entry) =>
        entry.type === "run-fold" ? [entry.label] : [],
      ),
    ).toEqual(["Worked for 8s"]);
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
    ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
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

    const here = EnvironmentId.make("here");
    const there = EnvironmentId.make("there");
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(subagent("local", "2026-06-20T00:00:03.000Z", 1, "running"), 1),
      projected(
        {
          ...subagent("remote", "2026-06-20T00:00:04.000Z", 2, "running"),
          childThreadId: null,
          remoteChild: { environmentId: there, threadId: sourceThreadId, label: "Remote" },
        },
        2,
      ),
      projected(assistantMessage("2026-06-20T00:00:05.000Z"), 3),
    ]);
    for (const [environmentId, expected] of [
      [here, "local"],
      [there, "remote"],
    ] as const) {
      const collapsed = deriveThreadFeedPresentation(
        feed,
        latestRun,
        new Set(),
        new Set(),
        null,
        false,
        undefined,
        {
          hasSubagents: true,
          environmentId: here,
          childThreadInputs: [{ environmentId, id: sourceThreadId }],
          toolCallVisibility: "showAll",
          revealedMessageId: null,
        },
      );
      expect(visibleSubagentIds(collapsed)).toEqual([expected]);
    }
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

  it.each([
    ["linked", "running", "pending", "1 active agent"],
    ["local", "completed", "completed", "1 agent"],
  ] as const)("counts one %s agent for %s and %s follow-ups", (location, first, second, label) => {
    const followUp = (
      id: string,
      ordinal: number,
      status: "running" | "pending" | "completed",
    ): OrchestrationV2TurnItem => ({
      ...base(id, `2026-06-20T00:00:0${ordinal}.000Z`, ordinal),
      status,
      completedAt:
        status === "completed" ? DateTime.makeUnsafe(`2026-06-20T00:00:0${ordinal}.000Z`) : null,
      type: "subagent",
      subagentId: NodeId.make(id),
      origin: "app_owned",
      driver: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      childThreadId: location === "local" ? ThreadId.make("local-thread") : null,
      remoteChild:
        location === "local"
          ? undefined
          : {
              environmentId: EnvironmentId.make("linked"),
              threadId: ThreadId.make("remote-thread"),
              label: "Linked",
            },
      prompt: id,
      result: null,
    });
    const startedAt = "2026-06-20T00:00:01.000Z";
    const completedAt = second === "completed" ? "2026-06-20T00:00:06.000Z" : null;
    const feed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(followUp("initial", 2, "completed"), 1),
      projected(followUp("follow-up-1", 3, first), 2),
      projected(followUp("follow-up-2", 4, second), 3),
      ...(completedAt ? [projected({ ...assistantMessage(completedAt), ordinal: 5 }, 4)] : []),
    ]);
    const present = (expanded: boolean) =>
      deriveThreadFeedPresentation(
        feed,
        { runId, status: completedAt ? "completed" : "running", startedAt, completedAt },
        new Set(expanded ? [runId] : []),
        new Set(),
        completedAt ? null : startedAt,
        false,
        undefined,
        { hasSubagents: true, toolCallVisibility: "showAll", revealedMessageId: null },
      );
    const fold = present(false).find((entry) => entry.type === "run-fold");
    if (!fold) throw new Error("Expected a collapsed work row");
    expect(runFoldAgentsLink(fold, mSource)).toEqual({ label, active: completedAt === null });
    const expanded = present(true);
    expect(expanded.some((entry) => entry.type === "thinking")).toBe(false);
    const group = expanded.find((entry) => entry.type === "activity-group" && entry.agentToggle);
    expect(group).toMatchObject({
      agentToggle: { count: 1, summary: completedAt ? "Ran 1 subagent" : "Kicked off 1 subagent" },
    });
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
    const anchor = {
      ...command(),
      input: "Preparing workspace",
      deferredWork: { cursor: "earlier", itemCount: 2, lastOrdinal: 3 },
    };
    const visibleTurnItems = [
      projected(userMessage(), 0),
      projected(anchor, 1),
      projected(assistantMessage(), 2),
      projected({ ...command(), id: TurnItemId.make("live"), ordinal: 4 }, 3),
      projected(child("review", 5, "running"), 4),
    ];
    const earlier = deriveThreadFeedPresentation(
      buildThreadFeed(visibleTurnItems),
      latestRun,
      new Set(),
    ).find((entry) => entry.type === "run-fold");
    const loaded = mergeOlderHistoryIntoProjection(
      { ...v2Projection, visibleTurnItems },
      [projected({ ...command(), id: TurnItemId.make("loaded"), ordinal: 3 }, 0)],
      { anchorId: anchor.id, nextCursor: null },
    );
    const opened = deriveThreadFeedPresentation(
      buildThreadFeed(loaded.visibleTurnItems),
      latestRun,
      new Set([earlier!.runId]),
      new Set(),
      startedAt,
      false,
      undefined,
      { hasSubagents: true, toolCallVisibility: "showAll", revealedMessageId: null },
    );
    expect(opened.filter((entry) => entry.type === "run-fold")).toMatchObject([
      { runId, expanded: false, agents: { active: 1 } },
      { runId: earlier!.runId, expanded: true },
    ]);
    expect(
      opened.flatMap((entry) =>
        entry.type === "activity-group" ? entry.activities.map((a) => a.projectedItem.item.id) : [],
      ),
    ).toEqual(["loaded"]);
    const present = (
      tail: ReadonlyArray<OrchestrationV2TurnItem>,
      toolCallVisibility: "showAll" | "zen" = "showAll",
    ) =>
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
        false,
        undefined,
        { toolCallVisibility, revealedMessageId: null },
      );
    const thinkingLabel = (rows: ReadonlyArray<ThreadFeedEntry>) => {
      const row = rows.find((entry) => entry.type === "thinking");
      return row?.type === "thinking" && row.waitingOnSubagents ? row.label : undefined;
    };
    expect(present([]).map((row) => row.type)).toEqual(["message", "activity-group", "run-fold"]);
    expect(thinkingLabel(present([], "zen"))).toBe("Waiting on 2 subagents");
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
    const commandNotice: OrchestrationV2TurnItem = {
      ...base("command-notice", at(4), 4),
      type: "notification",
      source: { kind: "command" },
      outcome: "completed",
      summary: "Command finished",
    };
    expect(rows([user, step, passed, commandNotice], "zen", running)).toEqual([
      "user",
      "command-notice",
      "thinking:step",
    ]);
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

it.each(
  (["provider_error", "usage_limit"] as const).flatMap((failureClass) =>
    (["completed", "running"] as const).map((toolStatus) => ({ failureClass, toolStatus })),
  ),
)(
  "keeps a $failureClass failure visible while preceding $toolStatus work collapses and reopens cleanly",
  ({ failureClass, toolStatus }) => {
    const at = "2026-06-20T00:00:04.000Z";
    const error: OrchestrationV2TurnItem = {
      ...base("failure", at, 3),
      type: "error",
      status: "failed",
      failure: {
        class: failureClass,
        message: "The provider stopped this turn.\nRetry later.",
        code: null,
        retryable: true,
      },
    };
    const firstCommand: OrchestrationV2TurnItem = {
      ...base("command", "2026-06-20T00:00:02.000Z", 1),
      type: "command_execution",
      input: "pwd",
      output: "",
      exitCode: 0,
    };
    const secondCommand: OrchestrationV2TurnItem = {
      ...base("command-2", "2026-06-20T00:00:03.000Z", 2),
      type: "command_execution",
      status: toolStatus,
      completedAt:
        toolStatus === "running" ? null : DateTime.makeUnsafe("2026-06-20T00:00:03.000Z"),
      input: "ls",
      output: "",
      ...(toolStatus === "completed" ? { exitCode: 0 } : {}),
    };
    const sourceFeed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(firstCommand, 1),
      projected(secondCommand, 2),
      projected(error, 3),
    ]);
    const historicalFeed = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "completed", startedAt: at, completedAt: at },
      new Set(),
    );
    const whileWorking = deriveThreadFeedPresentation(
      sourceFeed,
      { runId: RunId.make("newer-run"), status: "running", startedAt: at, completedAt: null },
      new Set(),
    );
    for (const entry of historicalFeed) {
      expect(whileWorking.find((row) => row.id === entry.id)).toBe(entry);
    }

    const latestFailedRun = { runId, status: "failed" as const, startedAt: at, completedAt: at };
    const latestFeed = deriveThreadFeedPresentation(sourceFeed, latestFailedRun, new Set());
    for (const collapsedFeed of [historicalFeed, latestFeed]) {
      expect(collapsedFeed.find((entry) => entry.type === "run-fold")).toMatchObject({
        runId,
        expanded: false,
      });
      expect(collapsedFeed.find((entry) => entry.type === "work-toggle")).toBeUndefined();
      const activities = collapsedFeed.flatMap((entry) =>
        entry.type === "activity-group" ? entry.activities : [],
      );
      expect(activities.map((activity) => activity.projectedItem.item.id)).toEqual(["failure"]);
      expect(activities.at(-1)).toMatchObject({
        detail: error.failure.message,
        createdAt: at,
        canExpand: false,
        prominent: true,
      });
    }

    const expanded = deriveThreadFeedPresentation(sourceFeed, latestFailedRun, new Set([runId]));
    expect(expanded.find((entry) => entry.type === "run-fold")).toMatchObject({
      runId,
      expanded: true,
    });
    const workToggle = expanded.find((entry) => entry.type === "work-toggle");
    expect(workToggle).toMatchObject({
      hiddenCount: 2,
      expanded: false,
    });
    expect(
      expanded.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem.item.id)
          : [],
      ),
    ).toEqual(["failure"]);

    const expandedTools = deriveThreadFeedPresentation(
      sourceFeed,
      latestFailedRun,
      new Set([runId]),
      new Set(workToggle ? [workToggle.groupId] : []),
    );
    expect(
      expandedTools.flatMap((entry) =>
        entry.type === "activity-group"
          ? entry.activities.map((activity) => activity.projectedItem.item.id)
          : [],
      ),
    ).toEqual(["command", "command-2", "failure"]);
  },
);

it.each(
  (
    [
      ["failed"],
      ["running"],
      ["running", "running"],
      ["failed", "failed"],
      ["failed", "running"],
      ["completed", "failed"],
      ["failed", "completed"],
      ["completed", "running"],
      ["running", "completed"],
      ["completed", "completed"],
      ["failed", "completed", "completed"],
    ] as const
  ).map((statuses) => ({ statuses })),
)(
  "keeps trailing $statuses tools after the final reply visible while preceding work collapses",
  ({ statuses }) => {
    const at = "2026-06-20T00:00:05.000Z";
    const precedingCommand: OrchestrationV2TurnItem = {
      ...base("command-before", "2026-06-20T00:00:02.000Z", 1),
      type: "command_execution",
      input: "pwd",
      output: "",
      exitCode: 0,
    };
    const reply = assistantMessage("2026-06-20T00:00:03.000Z");
    const trailingFailedCommand: OrchestrationV2TurnItem = {
      ...base("command-after-failed", "2026-06-20T00:00:04.000Z", 3),
      type: "command_execution",
      status: "failed",
      input: "false",
      output: "exit status 1",
      exitCode: 1,
    };
    const error: OrchestrationV2TurnItem = {
      ...base("failure", at, statuses.length + 3),
      type: "error",
      status: "failed",
      failure: {
        class: "provider_error",
        message: "The provider stopped this turn.",
        code: null,
        retryable: true,
      },
    };
    const trailingCommands = statuses.map((status, index): OrchestrationV2TurnItem => ({
      ...trailingFailedCommand,
      id: TurnItemId.make(`trailing-${index}`),
      ordinal: index + 3,
      status,
      input: status === "failed" ? "false" : "pwd",
      output: status === "failed" ? "exit status 1" : "",
      exitCode: status === "running" ? undefined : status === "failed" ? 1 : 0,
      completedAt: status === "running" ? null : trailingFailedCommand.completedAt,
    }));
    const sourceFeed = buildThreadFeed([
      projected(userMessage(), 0),
      projected(precedingCommand, 1),
      projected(reply, 2),
      ...trailingCommands.map((item, index) => projected(item, index + 3)),
      projected(error, statuses.length + 3),
    ]);
    const hasCollapsibleCompletedPair = statuses.some(
      (status, index) => status === "completed" && statuses[index + 1] === "completed",
    );
    const nonCompletedIds = trailingCommands
      .filter((item) => item.status !== "completed")
      .map((item) => item.id);
    for (const latestRun of [
      { runId, status: "failed" as const, startedAt: "2026-06-20T00:00:01.000Z", completedAt: at },
      {
        runId: RunId.make("newer-run"),
        status: "completed" as const,
        startedAt: at,
        completedAt: at,
      },
    ]) {
      const feed = deriveThreadFeedPresentation(sourceFeed, latestRun, new Set());
      expect(feed.some((entry) => entry.type === "run-fold")).toBe(true);
      expect(feed.some((entry) => entry.type === "work-toggle")).toBe(false);
      const visibleGroups = (rows: ReadonlyArray<ThreadFeedEntry>) =>
        rows.flatMap((entry) =>
          entry.type === "activity-group"
            ? [entry.activities.map((activity) => activity.projectedItem.item.id)]
            : [],
        );
      const visibleIds = (rows: ReadonlyArray<ThreadFeedEntry>) => visibleGroups(rows).flat();
      expect(visibleGroups(feed)).toEqual([...nonCompletedIds.map((id) => [id]), ["failure"]]);
      const expanded = deriveThreadFeedPresentation(sourceFeed, latestRun, new Set([runId]));
      const workToggle = expanded.find((entry) => entry.type === "work-toggle");
      if (hasCollapsibleCompletedPair) {
        expect(workToggle).toMatchObject({ hiddenCount: 2, expanded: false });
        for (const id of nonCompletedIds) {
          expect(visibleGroups(expanded)).toContainEqual([id]);
        }
      } else {
        expect(workToggle).toBeUndefined();
        expect(visibleGroups(expanded)).toEqual([
          ["command-before"],
          ...trailingCommands.map((item) => [item.id]),
          ["failure"],
        ]);
      }
      const expandedTools = deriveThreadFeedPresentation(
        sourceFeed,
        latestRun,
        new Set([runId]),
        new Set(workToggle ? [workToggle.groupId] : []),
      );
      expect(visibleIds(expandedTools)).toEqual([
        "command-before",
        ...trailingCommands.map((item) => item.id),
        "failure",
      ]);
    }
  },
);

it("keeps contiguous mid-turn tool calls in one group across a non-zero command failure", () => {
  const command = (
    id: string,
    second: number,
    status: "completed" | "failed",
  ): OrchestrationV2TurnItem => ({
    ...base(id, `2026-06-20T00:00:0${second}.000Z`, second),
    type: "command_execution",
    status,
    input: status === "failed" ? "false" : "pwd",
    output: status === "failed" ? "exit status 1" : "",
    exitCode: status === "failed" ? 1 : 0,
  });
  const sourceFeed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(command("cmd-1", 1, "completed"), 1),
    projected(command("cmd-2", 2, "failed"), 2),
    projected(command("cmd-3", 3, "completed"), 3),
  ]);
  const activityGroups = sourceFeed.filter((entry) => entry.type === "activity-group");
  expect(activityGroups).toHaveLength(1);
  expect(activityGroups[0]?.activities.map((activity) => activity.projectedItem.item.id)).toEqual([
    "cmd-1",
    "cmd-2",
    "cmd-3",
  ]);

  const activeFeed = deriveThreadFeedPresentation(
    sourceFeed,
    {
      runId,
      status: "running",
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: null,
    },
    new Set(),
    new Set(),
    "2026-06-20T00:00:01.000Z",
  );
  expect(activeFeed.filter((entry) => entry.type === "work-toggle")).toMatchObject([
    { hiddenCount: 3, live: true },
  ]);

  const completedFeed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(command("cmd-1", 1, "completed"), 1),
    projected(command("cmd-2", 2, "failed"), 2),
    projected(command("cmd-3", 3, "completed"), 3),
    projected(assistantMessage("2026-06-20T00:00:05.000Z"), 4),
  ]);
  const expandedCompleted = deriveThreadFeedPresentation(
    completedFeed,
    {
      runId,
      status: "completed",
      startedAt: "2026-06-20T00:00:01.000Z",
      completedAt: "2026-06-20T00:00:05.000Z",
    },
    new Set([runId]),
  );
  expect(expandedCompleted.filter((entry) => entry.type === "work-toggle")).toMatchObject([
    { hiddenCount: 3, expanded: false, hasFailure: false },
  ]);
});

it("settles superseded reasoning before splitting a settled trailing activity group", () => {
  const at = "2026-06-20T00:00:06.000Z";
  const trailingReasoning: OrchestrationV2TurnItem = {
    ...base("trailing-reasoning", "2026-06-20T00:00:04.000Z", 2),
    type: "reasoning",
    status: "running",
    completedAt: null,
    text: "Checking the output before finishing.",
    streaming: true,
  };
  const trailingCommand: OrchestrationV2TurnItem = {
    ...base("trailing-command", "2026-06-20T00:00:05.000Z", 3),
    type: "command_execution",
    status: "completed",
    input: "pwd",
    output: "",
    exitCode: 0,
  };
  const sourceFeed = buildThreadFeed([
    projected(userMessage(), 0),
    projected(assistantMessage("2026-06-20T00:00:03.000Z"), 1),
    projected(trailingReasoning, 2),
    projected(trailingCommand, 3),
  ]);
  const latestRun = {
    runId,
    status: "failed" as const,
    startedAt: "2026-06-20T00:00:01.000Z",
    completedAt: at,
  };
  const collapsed = deriveThreadFeedPresentation(sourceFeed, latestRun, new Set());
  expect(collapsed.some((entry) => entry.type === "run-fold")).toBe(true);
  expect(collapsed.some((entry) => entry.type === "activity-group")).toBe(false);

  const expanded = deriveThreadFeedPresentation(sourceFeed, latestRun, new Set([runId]));
  expect(expanded.filter((entry) => entry.type === "work-toggle")).toMatchObject([
    { hiddenCount: 2, expanded: false },
  ]);
});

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
    { folds: "toggled", expandedRunIds: null },
  ])("matches a fresh build after every update with $folds runs", ({ expandedRunIds }) => {
    const cache = createThreadFeedCache();
    const expandedAt = (index: number) =>
      expandedRunIds ?? new Set<RunId>(index % 2 === 0 ? [] : [runs[0]]);
    const streamed = steps.map((step, index) => present(step, expandedAt(index), cache));
    const fresh = steps.map((step, index) => present(step, expandedAt(index)));
    // Closures on activities are not part of what a row shows.
    const values = (rows: ReadonlyArray<ThreadFeedEntry>) => JSON.parse(JSON.stringify(rows));
    for (const [index, rows] of streamed.entries()) {
      expect(values(rows), `step ${index}`).toEqual(values(fresh[index]!));
    }
  });

  it("keeps a pending secret request below new replies until it is answered", () => {
    const secret = (secretStatus: "pending" | "saved"): OrchestrationV2TurnItem => ({
      ...item("secret", 14, runs[1]),
      type: "secret_request",
      label: "Token",
      reason: "Sign in",
      secretStatus,
    });
    const pending = secret("pending");
    const cache = createThreadFeedCache();
    const lastRows = [
      { request: pending, text: "W" },
      { request: pending, text: "Working" },
      { request: secret("saved"), text: "Working" },
    ].map(({ request, text }) => {
      const items = [
        ...history.slice(0, 8),
        request,
        ...history.slice(8),
        reply("a3", 22, runs[2], text, true),
      ];
      const rows = present({ items, latestRun: running }, new Set(runs), cache);
      const isRequest = (entry: ThreadFeedEntry) =>
        entry.type === "activity-group" &&
        entry.activities[0]?.projectedItem.item.type === "secret_request";
      return [rows.filter(isRequest).length, rows.findIndex(isRequest) === rows.length - 1];
    });
    expect(lastRows).toEqual([
      [1, true],
      [1, true],
      [1, false],
    ]);
  });

  it("keeps every loaded row when an older page or a new prompt arrives", () => {
    const cache = createThreadFeedCache();
    const presentRows = (
      rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
      latestRun: ThreadFeedLatestRun,
    ) =>
      deriveThreadFeedPresentation(
        buildThreadFeed(rows, { cache }),
        latestRun,
        new Set([runs[1]]),
        new Set(),
        latestRun.status === "running" ? at(20) : null,
        false,
        cache,
      );
    const loaded = [
      user("u2", 10, runs[1]),
      shell("s2", 11, runs[1]),
      reply("a2", 13, runs[1]),
    ].map((entry, position) => projected(entry, position));
    const latest = { ...settled, runId: runs[1], startedAt: at(10), completedAt: at(13) };
    const before = presentRows(loaded, latest);
    const page = [user("u1", 1, runs[0]), reply("a1", 4, runs[0])];
    const withPage = [
      ...page.map((entry, position) => projected(entry, position)),
      ...loaded.map((entry) => ({ ...entry, position: entry.position + page.length })),
    ];
    const afterPage = presentRows(withPage, latest);
    expect(afterPage.slice(-before.length).every((entry, index) => entry === before[index])).toBe(
      true,
    );
    const afterPrompt = presentRows([...withPage, projected(user("u3", 20, runs[2]), 5)], running);
    expect(afterPage.every((entry, index) => entry === afterPrompt[index])).toBe(true);
    const inherited = withPage.map((entry) => ({ ...entry, visibility: "inherited" as const }));
    expect(
      presentRows(inherited, latest).every(
        (entry) => entry.type !== "message" || entry.message.visibility === "inherited",
      ),
    ).toBe(true);
  });

  it("retimes only the run that the loaded history starts inside", () => {
    const cache = createThreadFeedCache();
    const feed = buildThreadFeed(
      [
        shell("s1", 5, runs[0]),
        reply("a1", 7, runs[0]),
        user("u2", 10, runs[1]),
        shell("s2", 11, runs[1]),
        reply("a2", 13, runs[1]),
        user("u3", 20, runs[2]),
      ].map(row),
      { cache },
    );
    const [before, after] = [undefined, { id: runs[0], startedAt: DateTime.makeUnsafe(at(1)) }].map(
      (cutOffRun) =>
        deriveThreadFeedPresentation(feed, running, new Set(), new Set(), at(20), false, cache, {
          toolCallVisibility: "showAll",
          revealedMessageId: null,
          cutOffRun,
        }),
    );
    const fold = { type: "run-fold", runId: runs[0] };
    expect(before![0]).toMatchObject({ ...fold, label: "Worked for 2s" });
    expect(after![0]).toMatchObject({ ...fold, label: "Worked for 6s" });
    const isSecondRun = (entry: ThreadFeedEntry) =>
      entry.type === "run-fold" && entry.runId === runs[1];
    expect(after!.find(isSecondRun)).toBe(before!.find(isSecondRun));
  });

  it("recounts an earlier run when its workflow gains agents", () => {
    const cache = createThreadFeedCache();
    const items = [user("u1", 1, runs[0]), lateChild, user("u3", 20, runs[2])];
    const feed = buildThreadFeed(items.map(row), { cache });
    const folds = [2, 5].map((total) =>
      deriveThreadFeedPresentation(feed, running, new Set(), new Set(), at(20), false, cache, {
        toolCallVisibility: "showAll",
        revealedMessageId: null,
        hasSubagents: true,
        workflowAgents: new Map([["child", { live: 1, total }]]),
      }).find((entry) => entry.type === "run-fold"),
    );
    expect(folds).toMatchObject([{ agents: { total: 2 } }, { agents: { total: 5 } }]);
  });

  it("regroups earlier work when its attempt or node arrives after it", () => {
    const [first, second] = [NodeId.make("root-a"), NodeId.make("root-b")];
    const step = NodeId.make("step-b");
    const rows = [
      user("u1", 1, runs[0]),
      { ...shell("s1", 2, runs[0]), nodeId: first },
      { ...shell("s2", 3, runs[0]), nodeId: step },
      reply("a1", 4, runs[0]),
      user("u2", 10, runs[1]),
      shell("s3", 11, runs[1]),
    ].map(row);
    const attempt = (id: string, rootNodeId: NodeId) =>
      ({ id: RunAttemptId.make(id), runId: runs[0], rootNodeId }) as OrchestrationV2RunAttempt;
    const node = {
      id: step,
      rootNodeId: second,
      parentNodeId: null,
    } as OrchestrationV2ExecutionNode;
    const attempts = [attempt("attempt-a", first), attempt("attempt-b", second)];
    const cache = createThreadFeedCache();
    const attemptIds = [
      { attempts: [], nodes: [] },
      { attempts, nodes: [] },
      { attempts, nodes: [node] },
      { attempts: attempts.slice(1), nodes: [node] },
    ].map((records) =>
      buildThreadFeed(rows, { ...records, cache }).flatMap((entry) =>
        entry.type === "activity-group" && entry.runId === runs[0]
          ? [entry.activities.map((activity) => activity.attemptId)]
          : [],
      ),
    );
    expect(attemptIds).toEqual([
      [[null, null]],
      [["attempt-a"], [null]],
      [["attempt-a"], ["attempt-b"]],
      [[null], ["attempt-b"]],
    ]);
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
  const text = "Considering the pending approval\n".repeat(500);
  expect(formatLiveThoughtPreview(" ".repeat(10_000) + text)).toBe(formatLiveThoughtPreview(text));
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

it("keeps live streaming subscriptions when a reasoning or assistant preview starts formatting-only", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const latestRun: ThreadFeedLatestRun = {
    runId,
    status: "running",
    startedAt: at,
    completedAt: null,
  };
  const olderReasoning: OrchestrationV2TurnItem = {
    ...base("older-reasoning", at, 1),
    type: "reasoning",
    text: "Checking the feed",
    streaming: false,
  };
  const formattingOnlyReasoning: OrchestrationV2TurnItem = {
    ...base("formatting-only-reasoning", at, 2),
    type: "reasoning",
    status: "running",
    completedAt: null,
    text: "```",
    streaming: true,
  };
  const emptyReasoning: OrchestrationV2TurnItem = {
    ...base("empty-reasoning", at, 2),
    type: "reasoning",
    status: "running",
    completedAt: null,
    text: "",
    streaming: true,
  };
  const formattingOnlyReply: OrchestrationV2TurnItem = {
    ...assistantMessage(at),
    id: TurnItemId.make("formatting-only-reply"),
    ordinal: 3,
    status: "running",
    completedAt: null,
    text: "```",
    streaming: true,
  };
  const present = (
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    toolCallVisibility: "showAll" | "zen",
  ) =>
    deriveThreadFeedPresentation(
      buildThreadFeed(items.map((item, position) => projected(item, position))),
      latestRun,
      new Set(),
      new Set(),
      at,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );

  const zenAlone = present([userMessage(), formattingOnlyReasoning], "zen").find(
    (row) => row.type === "thinking",
  );
  expect(zenAlone).toMatchObject({
    type: "thinking",
    streamingSource: { type: "reasoning", itemId: formattingOnlyReasoning.id },
  });
  expect(zenAlone?.type === "thinking" ? zenAlone.label : "missing").toBeUndefined();

  const zenAfterVisible = present(
    [userMessage(), olderReasoning, formattingOnlyReasoning],
    "zen",
  ).find((row) => row.type === "thinking");
  expect(zenAfterVisible).toMatchObject({
    type: "thinking",
    label: "Checking the feed",
    streamingSource: { type: "reasoning", itemId: formattingOnlyReasoning.id },
  });

  const zenReplyAfterVisible = present(
    [userMessage(), olderReasoning, formattingOnlyReply],
    "zen",
  ).find((row) => row.type === "thinking");
  expect(zenReplyAfterVisible).toMatchObject({
    type: "thinking",
    label: "Checking the feed",
    streamingSource: { type: "assistant_message", itemId: formattingOnlyReply.id },
  });

  const groupAlone = present([userMessage(), formattingOnlyReasoning], "showAll").find(
    (row) => row.type === "work-toggle",
  );
  expect(groupAlone).toMatchObject({
    type: "work-toggle",
    summary: "Thinking",
    streamingThoughtItemId: formattingOnlyReasoning.id,
  });
  expect(groupAlone?.type === "work-toggle" ? groupAlone.thought : "missing").toBeUndefined();

  const groupAfterVisible = present(
    [userMessage(), olderReasoning, formattingOnlyReasoning],
    "showAll",
  ).find((row) => row.type === "work-toggle");
  expect(groupAfterVisible).toMatchObject({
    type: "work-toggle",
    summary: "Thinking",
    thought: "Checking the feed",
    streamingThoughtItemId: formattingOnlyReasoning.id,
  });

  const groupEmptyAfterVisible = present(
    [userMessage(), olderReasoning, emptyReasoning],
    "showAll",
  ).find((row) => row.type === "work-toggle");
  expect(groupEmptyAfterVisible).toMatchObject({
    type: "work-toggle",
    summary: "Thinking",
    thought: "Checking the feed",
    streamingThoughtItemId: emptyReasoning.id,
  });
});

it("marks compacted reasoning as expandable detail-fetch and preserves checkpoint changed-file counts", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const reasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning", at, 1),
    type: "reasoning",
    text: "Single-line reasoning preview…",
    textOmitted: true,
    streaming: false,
  };
  const checkpointMany: OrchestrationV2TurnItem = {
    ...base("compacted-checkpoint-many", at, 2),
    type: "checkpoint",
    checkpointId: CheckpointId.make("cp-many"),
    scopeId: CheckpointScopeId.make("scope-1"),
    files: [],
    filesTotal: { count: 40, additions: 210, deletions: 45 },
    filesOmitted: true,
  };
  const checkpointOne: OrchestrationV2TurnItem = {
    ...base("compacted-checkpoint-one", at, 3),
    type: "checkpoint",
    checkpointId: CheckpointId.make("cp-one"),
    scopeId: CheckpointScopeId.make("scope-1"),
    files: [],
    filesTotal: { count: 1, additions: 4, deletions: 1 },
    filesOmitted: true,
  };
  const checkpointSingleFile: OrchestrationV2TurnItem = {
    ...base("full-checkpoint-one", at, 4),
    type: "checkpoint",
    checkpointId: CheckpointId.make("cp-single"),
    scopeId: CheckpointScopeId.make("scope-1"),
    files: [{ path: "src/only.ts", kind: "modified", additions: 4, deletions: 1 }],
  };

  const fullReasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning", at, 1),
    type: "reasoning",
    text: "Full fetched reasoning text across multiple lines.\nSecond line.",
    streaming: false,
  };

  const feed = buildThreadFeed([projected(reasoning, 0)]);
  const reasoningRow = feed.flatMap((row) =>
    row.type === "activity-group" ? row.activities : [],
  )[0];
  expect(reasoningRow).toMatchObject({
    canExpand: true,
    fetchesDetail: true,
    detail: "Single-line reasoning preview…",
  });
  expect(formatItemCopyText(projected(reasoning, 0), fullReasoning)).toContain(fullReasoning.text);
  expect(formatItemCopyText(projected(checkpointMany, 1), checkpointMany)).toContain(
    "40 changed files",
  );
  expect(formatItemCopyText(projected(checkpointOne, 2), checkpointOne)).toContain(
    "1 changed file",
  );
  expect(formatItemCopyText(projected(checkpointSingleFile, 3), checkpointSingleFile)).toContain(
    "src/only.ts",
  );
});

it("fetches full detail on unexpanded long-press copy for compacted reasoning and subagent items and falls back cleanly on failure or abort", async () => {
  const at = "2026-06-20T00:00:02.000Z";
  const compactedReasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning-copy", at, 1),
    type: "reasoning",
    text: "Short reasoning preview…",
    textOmitted: true,
    streaming: false,
  };
  const fullReasoning: OrchestrationV2TurnItem = {
    ...base("compacted-reasoning-copy", at, 1),
    type: "reasoning",
    text: "Complete uncompacted reasoning body.\nWith every line preserved.",
    streaming: false,
  };
  const compactedSubagent: OrchestrationV2TurnItem = {
    ...base("compacted-subagent-copy", at, 2),
    type: "subagent",
    subagentId: NodeId.make("node:subagent-copy"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    title: "Audit cache",
    prompt: "",
    promptOmitted: true,
    result: "Preview result…",
    resultOmitted: true,
  };
  const {
    promptOmitted: _promptOmitted,
    resultOmitted: _resultOmitted,
    ...subagentBase
  } = compactedSubagent;
  const fullSubagent: OrchestrationV2TurnItem = {
    ...subagentBase,
    prompt: "Audit the full cache invalidation path across every worker.",
    result: "Full subagent report with every file and finding included.",
  };
  const plainReasoning: OrchestrationV2TurnItem = {
    ...base("plain-reasoning-copy", at, 3),
    type: "reasoning",
    text: "Short uncompacted thought.",
    streaming: false,
  };

  const rows = buildThreadFeed([
    projected(compactedReasoning, 0),
    projected(compactedSubagent, 1),
    projected(plainReasoning, 2),
  ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []));
  const [reasoningRow, subagentRow, plainRow] = rows;
  expect(reasoningRow?.fetchesDetail).toBe(true);
  expect(subagentRow?.fetchesDetail).toBe(true);
  expect(plainRow?.fetchesDetail).toBe(false);

  const fetchReasoning = vi.fn(async () => fullReasoning);
  const copiedReasoning = await resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: fetchReasoning,
  });
  expect(fetchReasoning).toHaveBeenCalledWith(
    {
      threadId: reasoningRow!.projectedItem.sourceThreadId,
      itemId: reasoningRow!.projectedItem.sourceItemId,
      revision: at,
    },
    expect.any(AbortSignal),
  );
  expect(copiedReasoning).toContain(fullReasoning.text);
  expect(copiedReasoning).not.toContain("Short reasoning preview…");

  const fetchSubagent = vi.fn(async () => fullSubagent);
  const copiedSubagent = await resolveWorkRowCopyText({
    row: subagentRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: fetchSubagent,
  });
  expect(fetchSubagent).toHaveBeenCalledWith(
    {
      threadId: subagentRow!.projectedItem.sourceThreadId,
      itemId: subagentRow!.projectedItem.sourceItemId,
      revision: at,
    },
    expect.any(AbortSignal),
  );
  expect(copiedSubagent).toContain(fullSubagent.prompt);
  expect(copiedSubagent).toContain(fullSubagent.result!);

  // Offline / unavailable fetch gracefully falls back to the preview text.
  const fallbackUnavailable = await resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: async () => null,
  });
  expect(fallbackUnavailable).toBe(reasoningRow!.getCopyText());

  const fallbackOfflineError = await resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    fetchTurnItem: async () => {
      throw new Error("offline");
    },
  });
  expect(fallbackOfflineError).toBe(reasoningRow!.getCopyText());

  // Already-expanded or non-compacted rows never trigger a fetch.
  const unusedFetch = vi.fn(async () => fullReasoning);
  expect(
    await resolveWorkRowCopyText({
      row: reasoningRow!,
      fetchedItem: fullReasoning,
      isRead: false,
      fetchTurnItem: unusedFetch,
    }),
  ).toContain(fullReasoning.text);
  expect(
    await resolveWorkRowCopyText({
      row: plainRow!,
      fetchedItem: null,
      isRead: false,
      fetchTurnItem: unusedFetch,
    }),
  ).toBe(plainRow!.getCopyText());
  expect(unusedFetch).not.toHaveBeenCalled();

  // Aborting (unmount or superseded long-press) suppresses stale clipboard writes.
  const abortController = new AbortController();
  const pendingCopy = resolveWorkRowCopyText({
    row: reasoningRow!,
    fetchedItem: null,
    isRead: false,
    signal: abortController.signal,
    fetchTurnItem: async (_request, signal) =>
      new Promise<OrchestrationV2TurnItem | null>((resolve) => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      }),
  });
  abortController.abort();
  expect(await pendingCopy).toBeNull();
});

describe("createWorkRowCopyCoordinator", () => {
  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function buildCopyRows() {
    const at = "2026-06-20T00:00:02.000Z";
    const compactedA: OrchestrationV2TurnItem = {
      ...base("compacted-row-a", at, 1),
      type: "reasoning",
      text: "Preview A…",
      textOmitted: true,
      streaming: false,
    };
    const fullA: OrchestrationV2TurnItem = {
      ...base("compacted-row-a", at, 1),
      type: "reasoning",
      text: "Full detail body for row A.",
      streaming: false,
    };
    const compactedB: OrchestrationV2TurnItem = {
      ...base("compacted-row-b", at, 2),
      type: "reasoning",
      text: "Preview B…",
      textOmitted: true,
      streaming: false,
    };
    const fullB: OrchestrationV2TurnItem = {
      ...base("compacted-row-b", at, 2),
      type: "reasoning",
      text: "Full detail body for row B.",
      streaming: false,
    };
    const plainB: OrchestrationV2TurnItem = {
      ...base("plain-row-b", at, 3),
      type: "reasoning",
      text: "Uncompacted row B text.",
      streaming: false,
    };
    const [rowA, rowBAsync, rowBSync] = buildThreadFeed([
      projected(compactedA, 0),
      projected(compactedB, 1),
      projected(plainB, 2),
    ]).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []));
    return { rowA: rowA!, rowBAsync: rowBAsync!, rowBSync: rowBSync!, fullA, fullB };
  }

  it("aborts row A and ignores its late resolution after a newer synchronous copy of row B completes", async () => {
    const { rowA, rowBSync, fullA } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();
    const deferredA = createDeferred<OrchestrationV2TurnItem | null>();
    let signalA: AbortSignal | undefined;

    let clipboard: string | null = null;
    let copiedRowId: string | null = null;
    const onCopy = vi.fn((rowId: string, value: string) => {
      copiedRowId = rowId;
      clipboard = value;
    });

    const copyA = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        signalA = signal;
        return deferredA.promise;
      },
    });
    expect(signalA?.aborted).toBe(false);
    expect(onCopy).not.toHaveBeenCalled();

    const copyB = coordinator.copy({
      row: rowBSync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: vi.fn(async () => null),
    });

    expect(signalA?.aborted).toBe(true);
    expect(copiedRowId).toBe(rowBSync.id);
    expect(clipboard).toBe(rowBSync.getCopyText());
    await copyB;

    // Even if row A's fetch ignores AbortSignal and resolves later, row B stays intact.
    deferredA.resolve(fullA);
    await copyA;

    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBSync.id);
    expect(clipboard).toBe(rowBSync.getCopyText());
  });

  it("ignores a slow detail fetch for row A that resolves after a newer async copy of row B starts or completes", async () => {
    const { rowA, rowBAsync, fullA, fullB } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();
    const deferredA = createDeferred<OrchestrationV2TurnItem | null>();
    const deferredB = createDeferred<OrchestrationV2TurnItem | null>();
    let signalA: AbortSignal | undefined;
    let signalB: AbortSignal | undefined;

    let clipboard: string | null = null;
    let copiedRowId: string | null = null;
    const onCopy = vi.fn((rowId: string, value: string) => {
      copiedRowId = rowId;
      clipboard = value;
    });

    const copyA = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        signalA = signal;
        return deferredA.promise;
      },
    });
    const copyB = coordinator.copy({
      row: rowBAsync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        signalB = signal;
        return deferredB.promise;
      },
    });

    expect(signalA?.aborted).toBe(true);
    expect(signalB?.aborted).toBe(false);

    // Row B finishes first; then row A resolves late.
    deferredB.resolve(fullB);
    await copyB;
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);

    deferredA.resolve(fullA);
    await copyA;
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);

    // Also verify when superseded row A resolves while row B's fetch is still pending.
    const deferredA2 = createDeferred<OrchestrationV2TurnItem | null>();
    const deferredB2 = createDeferred<OrchestrationV2TurnItem | null>();
    const copyA2 = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async () => deferredA2.promise,
    });
    const copyB2 = coordinator.copy({
      row: rowBAsync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async () => deferredB2.promise,
    });

    deferredA2.resolve(fullA);
    await copyA2;
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);

    deferredB2.resolve(fullB);
    await copyB2;
    expect(onCopy).toHaveBeenCalledTimes(2);
    expect(copiedRowId).toBe(rowBAsync.id);
    expect(clipboard).toContain(fullB.text);
  });

  it("drops an already-resolved fetch for row A when row B starts before A's continuation runs, and cancels cleanly on feed teardown", async () => {
    const { rowA, rowBSync, fullA } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();
    const deferredA = createDeferred<OrchestrationV2TurnItem | null>();

    let clipboard: string | null = null;
    let copiedRowId: string | null = null;
    const onCopy = vi.fn((rowId: string, value: string) => {
      copiedRowId = rowId;
      clipboard = value;
    });

    const copyA = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: () => deferredA.promise,
    });

    // Let resolveWorkRowCopyText format A's text before B starts, while B still runs ahead of the
    // coordinator's clipboard continuation so the final generation/abort guard is exercised.
    deferredA.resolve(fullA);
    await Promise.resolve();
    const copyB = coordinator.copy({
      row: rowBSync,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: vi.fn(async () => null),
    });

    await Promise.all([copyA, copyB]);
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(copiedRowId).toBe(rowBSync.id);
    expect(clipboard).toBe(rowBSync.getCopyText());

    // Cancel aborts in-flight requests and prevents late clipboard writes.
    const deferredAfterCancel = createDeferred<OrchestrationV2TurnItem | null>();
    let cancelSignal: AbortSignal | undefined;
    const copyC = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: async (_request, signal) => {
        cancelSignal = signal;
        return deferredAfterCancel.promise;
      },
    });
    coordinator.cancel();
    expect(cancelSignal?.aborted).toBe(true);
    deferredAfterCancel.resolve(fullA);
    await copyC;
    expect(onCopy).toHaveBeenCalledTimes(1);
  });

  it("prevents a slow work-row copy from overwriting a newer non-work-row clipboard action", async () => {
    const { rowA, fullA } = buildCopyRows();
    const coordinator = createWorkRowCopyCoordinator();

    let clipboard: string | null = null;
    const commitCopy = vi.fn((_rowId: string, value: string) => {
      // Simulates a shared clipboard-write observer cancelling pending work-row copies when writing.
      coordinator.cancel();
      clipboard = value;
    });
    const copyOtherClipboardAction = (value: string) => {
      coordinator.cancel();
      clipboard = value;
    };

    // Case 1: another clipboard action starts while the detail fetch is still in flight.
    const deferredInFlight = createDeferred<OrchestrationV2TurnItem | null>();
    let inFlightSignal: AbortSignal | undefined;
    const pendingInFlight = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy: commitCopy,
      fetchTurnItem: async (_request, signal) => {
        inFlightSignal = signal;
        return deferredInFlight.promise;
      },
    });
    expect(inFlightSignal?.aborted).toBe(false);

    copyOtherClipboardAction("$review-skill");
    expect(inFlightSignal?.aborted).toBe(true);

    // Even if the slow fetch ignores AbortSignal and resolves afterward, it must not overwrite the clipboard.
    deferredInFlight.resolve(fullA);
    await pendingInFlight;
    expect(commitCopy).not.toHaveBeenCalled();
    expect(clipboard).toBe("$review-skill");

    // Case 2: the detail fetch resolves, then another clipboard action cancels before the continuation runs.
    const deferredQueued = createDeferred<OrchestrationV2TurnItem | null>();
    const pendingQueued = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy: commitCopy,
      fetchTurnItem: () => deferredQueued.promise,
    });
    deferredQueued.resolve(fullA);
    await Promise.resolve();
    copyOtherClipboardAction("https://app.t3.codes/thread/123");
    await pendingQueued;
    expect(commitCopy).not.toHaveBeenCalled();
    expect(clipboard).toBe("https://app.t3.codes/thread/123");

    // Subsequent uninterrupted work-row copies still commit even when commitCopy triggers cancel().
    const deferredNext = createDeferred<OrchestrationV2TurnItem | null>();
    const pendingNext = coordinator.copy({
      row: rowA,
      fetchedItem: null,
      isRead: false,
      onCopy: commitCopy,
      fetchTurnItem: async () => deferredNext.promise,
    });
    deferredNext.resolve(fullA);
    await pendingNext;
    expect(commitCopy).toHaveBeenCalledTimes(1);
    expect(clipboard).toContain(fullA.text);
  });

  it("cancels another screen's pending work-row copy via shared clipboard-start notifications without cancelling itself", async () => {
    const { rowA, rowBAsync, rowBSync, fullA, fullB } = buildCopyRows();
    const clipboardListeners = new Set<() => void>();
    const notifyClipboardWriteStart = () => {
      for (const listener of clipboardListeners) {
        listener();
      }
    };
    const subscribeClipboardWriteStart = (listener: () => void) => {
      clipboardListeners.add(listener);
      return () => {
        clipboardListeners.delete(listener);
      };
    };

    const coordinatorA = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
    const coordinatorB = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
    const unsubA = subscribeClipboardWriteStart(() => coordinatorA.cancel());
    const unsubB = subscribeClipboardWriteStart(() => coordinatorB.cancel());

    let clipboard: string | null = null;
    const onCopyA = vi.fn((_rowId: string, value: string) => {
      notifyClipboardWriteStart();
      clipboard = value;
    });
    const onCopyB = vi.fn((_rowId: string, value: string) => {
      notifyClipboardWriteStart();
      clipboard = value;
    });

    try {
      // Screen A starts an async fetch, then Screen B starts its own async fetch.
      const deferredA = createDeferred<OrchestrationV2TurnItem | null>();
      const deferredB = createDeferred<OrchestrationV2TurnItem | null>();
      let signalA: AbortSignal | undefined;
      let signalB: AbortSignal | undefined;

      const copyA = coordinatorA.copy({
        row: rowA,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyA,
        fetchTurnItem: async (_request, signal) => {
          signalA = signal;
          return deferredA.promise;
        },
      });
      expect(signalA?.aborted).toBe(false);

      const copyB = coordinatorB.copy({
        row: rowBAsync,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyB,
        fetchTurnItem: async (_request, signal) => {
          signalB = signal;
          return deferredB.promise;
        },
      });
      expect(signalA?.aborted).toBe(true);
      expect(signalB?.aborted).toBe(false);

      // Even if Screen A's older fetch resolves first, it must not write or cancel Screen B.
      deferredA.resolve(fullA);
      await copyA;
      expect(onCopyA).not.toHaveBeenCalled();
      expect(clipboard).toBeNull();
      expect(signalB?.aborted).toBe(false);

      deferredB.resolve(fullB);
      await copyB;
      expect(onCopyB).toHaveBeenCalledTimes(1);
      expect(clipboard).toContain(fullB.text);

      // Screen A's fetch already resolved before Screen B starts, ahead of A's continuation.
      const deferredA2 = createDeferred<OrchestrationV2TurnItem | null>();
      const deferredB2 = createDeferred<OrchestrationV2TurnItem | null>();
      let signalB2: AbortSignal | undefined;

      const copyA2 = coordinatorA.copy({
        row: rowA,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyA,
        fetchTurnItem: () => deferredA2.promise,
      });
      deferredA2.resolve(fullA);
      await Promise.resolve();

      const copyB2 = coordinatorB.copy({
        row: rowBAsync,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyB,
        fetchTurnItem: async (_request, signal) => {
          signalB2 = signal;
          return deferredB2.promise;
        },
      });

      await copyA2;
      expect(onCopyA).not.toHaveBeenCalled();
      expect(signalB2?.aborted).toBe(false);

      deferredB2.resolve(fullB);
      await copyB2;
      expect(onCopyB).toHaveBeenCalledTimes(2);
      expect(clipboard).toContain(fullB.text);

      // A synchronous copy on Screen B cancels Screen A's pending fetch before A resolves late.
      const deferredA3 = createDeferred<OrchestrationV2TurnItem | null>();
      let signalA3: AbortSignal | undefined;
      const copyA3 = coordinatorA.copy({
        row: rowA,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyA,
        fetchTurnItem: async (_request, signal) => {
          signalA3 = signal;
          return deferredA3.promise;
        },
      });
      const copyB3 = coordinatorB.copy({
        row: rowBSync,
        fetchedItem: null,
        isRead: false,
        onCopy: onCopyB,
        fetchTurnItem: vi.fn(async () => null),
      });
      expect(signalA3?.aborted).toBe(true);
      expect(clipboard).toBe(rowBSync.getCopyText());
      await copyB3;

      deferredA3.resolve(fullA);
      await copyA3;
      expect(onCopyA).not.toHaveBeenCalled();
      expect(onCopyB).toHaveBeenCalledTimes(3);
      expect(clipboard).toBe(rowBSync.getCopyText());
    } finally {
      unsubA();
      unsubB();
    }
  });
});

it.each(["hideAll", "hideSuccessful"] as const)(
  "keeps a deferredTurn run-fold reachable under %s without leaking the hidden tool row",
  (toolCallVisibility) => {
    const makeFeed = (deferredTurn: boolean) => {
      const cmd: OrchestrationV2TurnItem = {
        ...command(),
        id: TurnItemId.make("cmd-anchor"),
        ordinal: 2,
        deferredWork: {
          cursor: "cursor-v2",
          itemCount: 160,
          lastOrdinal: 161,
          ...(deferredTurn ? { deferredTurn: true as const } : {}),
        },
      };
      const answer: OrchestrationV2TurnItem = {
        ...assistantMessage(),
        ordinal: 162,
      };
      return buildThreadFeed([
        projected(userMessage(), 0),
        projected(cmd, 1),
        projected(answer, 2),
      ]);
    };

    const latestRun: ThreadFeedLatestRun = {
      runId,
      status: "completed",
      startedAt: "2026-06-20T00:00:00.000Z",
      completedAt: "2026-06-20T00:00:10.000Z",
    };

    const collapsed = deriveThreadFeedPresentation(
      makeFeed(true),
      latestRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(collapsed.find((row) => row.type === "run-fold")).toMatchObject({
      type: "run-fold",
      runId,
      expanded: false,
      deferredWorkItemIds: ["cmd-anchor"],
    });
    expect(
      collapsed.some((row) => row.type === "activity-group" || row.type === "work-toggle"),
    ).toBe(false);

    const expanded = deriveThreadFeedPresentation(
      makeFeed(true),
      latestRun,
      new Set([runId]),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(expanded.find((row) => row.type === "run-fold")).toMatchObject({
      type: "run-fold",
      runId,
      expanded: true,
      deferredWorkItemIds: ["cmd-anchor"],
    });
    expect(
      expanded.some((row) => row.type === "activity-group" || row.type === "work-toggle"),
    ).toBe(false);

    const legacyCollapsed = deriveThreadFeedPresentation(
      makeFeed(false),
      latestRun,
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(legacyCollapsed.some((row) => row.type === "run-fold")).toBe(false);
  },
);

it("names the running command while a Read sent with it waits its turn", () => {
  const at = "2026-06-20T00:00:02.000Z";
  const running = { status: "running" as const, completedAt: null };
  const runningCommand: OrchestrationV2TurnItem = {
    ...base("item-command", at, 1),
    ...running,
    type: "command_execution",
    input: "vp check",
  };
  const queuedRead: OrchestrationV2TurnItem = {
    ...base("item-read", at, 2),
    ...running,
    type: "dynamic_tool",
    toolName: "Read",
    viewedImagePath: "/repo/shot.png",
    input: { file_path: "/repo/shot.png" },
  };
  const feed = deriveThreadFeedPresentation(
    buildThreadFeed(
      [userMessage(), runningCommand, queuedRead].map((item, position) =>
        projected(item, position),
      ),
    ),
    { runId, status: "running", startedAt: at, completedAt: null },
    new Set(),
    new Set(),
    at,
  );

  expect(feed.find((entry) => entry.type === "work-toggle")).toMatchObject({
    live: true,
    summary: "Running vp",
  });
});

it("holds back a run-less reply's footer only while run-less work is active", () => {
  const imported = { runId: null, streaming: false };
  const idle = { unsettledRunId: null, runlessWorkActive: false };
  expect(feedReplyIsInProgress(imported, idle)).toBe(false);
  expect(feedReplyIsInProgress(imported, { ...idle, unsettledRunId: RunId.make("run") })).toBe(
    false,
  );
  expect(feedReplyIsInProgress(imported, { ...idle, runlessWorkActive: true })).toBe(true);
});
