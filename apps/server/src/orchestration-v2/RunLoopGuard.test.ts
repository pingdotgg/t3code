import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_RUN_LOOP_GUARD_SETTINGS } from "@t3tools/contracts/runLoopGuard";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

import {
  extractToolItemErrorSignature,
  makeRunLoopGuardState,
  resolveRunLoopRole,
  seedRunLoopGuardState,
  stepRunLoopGuard,
} from "./RunLoopGuard.ts";

const driver = ProviderDriverKind.make("codex");
const threadId = ThreadId.make("thread:guard");
const runId = RunId.make("run:guard");
const attemptId = RunAttemptId.make("attempt:guard");
const rootNodeId = NodeId.make("node:guard");
const rootProviderThreadId = ProviderThreadId.make("provider-thread:guard");
const rootProviderTurnId = ProviderTurnId.make("provider-turn:guard:1");
const now = DateTime.makeUnsafe(0);

const failedCall = {
  threadId,
  runId,
  nodeId: rootNodeId,
  providerThreadId: rootProviderThreadId,
  providerTurnId: rootProviderTurnId,
  nativeItemRef: null,
  parentItemId: null,
  status: "failed",
  title: "Tool failed",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
} as const;

type ToolFailureItem<Item = OrchestrationV2TurnItem> = Item extends {
  type:
    | "web_search"
    | "file_search"
    | "dynamic_tool"
    | "command_execution"
    | "file_change"
    | "subagent";
}
  ? Omit<Item, keyof typeof failedCall | "id" | "ordinal"> & { title?: string | null }
  : never;

function makeCommandItem(input: {
  readonly id: string;
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly command?: string;
  readonly output?: string;
  readonly exitCode?: number;
  readonly outputIndicatesFailure?: boolean;
}): Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "turn_item.updated" }> {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: TurnItemId.make(input.id),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: rootProviderThreadId,
      providerTurnId: rootProviderTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: input.status ?? "completed",
      title: "Run command",
      startedAt: now,
      completedAt: input.status === "running" ? null : now,
      updatedAt: now,
      type: "command_execution",
      input: input.command ?? "npm test",
      ...(input.output === undefined ? {} : { output: input.output }),
      ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
      ...(input.outputIndicatesFailure === undefined
        ? {}
        : { outputIndicatesFailure: input.outputIndicatesFailure }),
    },
  };
}

function makeDynamicToolItem(input: {
  readonly id: string;
  readonly toolName: string;
  readonly status?: OrchestrationV2TurnItem["status"];
  readonly output?: unknown;
  readonly providerStepId?: string;
}): ProviderAdapter.ProviderAdapterV2Event {
  return {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: TurnItemId.make(input.id),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: rootProviderThreadId,
      providerTurnId: rootProviderTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: input.status ?? "completed",
      title: input.toolName,
      ...(input.providerStepId === undefined ? {} : { providerStepId: input.providerStepId }),
      startedAt: now,
      completedAt: input.status === "running" ? null : now,
      updatedAt: now,
      type: "dynamic_tool",
      toolName: input.toolName,
      input: {},
      ...(input.output === undefined ? {} : { output: input.output }),
    },
  };
}

function makeTurnEvent(input: {
  readonly turnId: string;
  readonly status: "running" | "completed" | "failed" | "interrupted";
  readonly providerThreadId?: ProviderThreadId;
  readonly runAttemptId?: RunAttemptId | null;
}): Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "provider_turn.updated" }> {
  return {
    type: "provider_turn.updated",
    driver,
    threadId,
    providerTurn: {
      id: ProviderTurnId.make(input.turnId),
      providerThreadId: input.providerThreadId ?? rootProviderThreadId,
      nodeId: rootNodeId,
      runAttemptId: input.runAttemptId === undefined ? attemptId : input.runAttemptId,
      nativeTurnRef: null,
      ordinal: 1,
      status: input.status,
      startedAt: now,
      completedAt: input.status === "running" ? null : now,
    },
  };
}

describe("RunLoopGuard", () => {
  it("classifies interactive, scheduled, maintenance, and delegated runs accurately", () => {
    const baseMessage = {
      createdBy: "user" as const,
    };
    const rootLineage = {
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    };

    assert.equal(
      resolveRunLoopRole({ appThread: rootLineage, run: {}, message: baseMessage }),
      "interactive",
    );
    assert.equal(
      resolveRunLoopRole({
        appThread: rootLineage,
        run: {},
        message: { ...baseMessage, scheduledTaskId: ScheduledTaskId.make("sched:1") },
      }),
      "scheduled",
    );
    assert.equal(
      resolveRunLoopRole({
        appThread: rootLineage,
        run: {},
        message: { createdBy: "system" },
      }),
      "maintenance",
    );
    assert.equal(
      resolveRunLoopRole({
        appThread: {
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        },
        run: {},
        message: baseMessage,
      }),
      "delegated",
    );
    assert.equal(
      resolveRunLoopRole({
        appThread: {
          ...rootLineage,
          delegatedFrom: {
            environmentId: EnvironmentId.make("env:remote"),
            threadId,
            title: "Remote",
          },
        },
        run: {},
        message: baseMessage,
      }),
      "delegated",
    );
    assert.equal(
      resolveRunLoopRole({
        appThread: rootLineage,
        run: { delegatedTaskId: NodeId.make("task:1") },
        message: baseMessage,
      }),
      "delegated",
    );
    // User-owned interactive thread woken by a background-task/delegate continuation stays interactive.
    assert.equal(
      resolveRunLoopRole({
        appThread: { ...rootLineage, createdBy: "user" },
        run: {},
        message: { createdBy: "agent" },
      }),
      "interactive",
    );
  });

  it("normalizes timestamps, UUIDs, temp paths, PIDs, and durations into identical signatures", () => {
    const first = makeCommandItem({
      id: "item:1",
      status: "failed",
      exitCode: 1,
      output:
        "\u001b[31m[2026-11-28T01:02:03.456Z] pid 41234 failed on /tmp/tmp-a1b2c3/run.log " +
        "(req 550e8400-e29b-41d4-a716-446655440000) in 142ms: ENOENT\u001b[0m",
    });
    const second = makeCommandItem({
      id: "item:2",
      status: "failed",
      exitCode: 1,
      output:
        "[2026-11-28T09:55:11.999Z] pid:99812 failed on /private/tmp/tmp-z9y8x7/run.log " +
        "(req 123e4567-e89b-12d3-a456-426614174000) in 918ms: ENOENT",
    });
    const thirdDistinctExit = makeCommandItem({
      id: "item:3",
      status: "failed",
      exitCode: 2,
      output:
        "[2026-11-28T09:55:11.999Z] pid:99812 failed on /tmp/tmp-z9y8x7/run.log " +
        "(req 123e4567-e89b-12d3-a456-426614174000) in 918ms: ENOENT",
    });

    if (first.type !== "turn_item.updated" || second.type !== "turn_item.updated") {
      assert.fail("expected turn_item.updated");
    }
    if (thirdDistinctExit.type !== "turn_item.updated") {
      assert.fail("expected turn_item.updated");
    }
    const sig1 = extractToolItemErrorSignature(first.turnItem);
    const sig2 = extractToolItemErrorSignature(second.turnItem);
    const sig3 = extractToolItemErrorSignature(thirdDistinctExit.turnItem);

    assert.isDefined(sig1);
    assert.equal(sig1, sig2);
    assert.notEqual(sig1, sig3);
  });

  it("trips thrash circuit breaker on the 3rd consecutive identical error signature", () => {
    const state = makeRunLoopGuardState({ role: "scheduled" });

    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({
          id: "err:1",
          status: "failed",
          exitCode: 1,
          output: "2026-11-28T10:00:01Z /tmp/build-111/out.js: permission denied",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    // Repeated failed snapshot for the same item id must not double count.
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({
          id: "err:1",
          status: "failed",
          exitCode: 1,
          output: "2026-11-28T10:00:01Z /tmp/build-111/out.js: permission denied",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({
          id: "err:2",
          status: "completed",
          exitCode: 1,
          output: "2026-11-28T10:00:02Z /var/folders/xx/build-222/out.js: permission denied",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    const tripped = stepRunLoopGuard(state, {
      event: makeCommandItem({
        id: "err:3",
        status: "failed",
        exitCode: 1,
        output: "2026-11-28T10:00:03Z C:\\Windows\\Temp\\build-333\\out.js: permission denied",
      }),
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      rootProviderThreadId,
    });

    assert.isNotNull(tripped);
    assert.equal(tripped.code, "thrash_circuit_breaker");
    assert.equal(tripped.observedCount, 3);
    assert.equal(tripped.limit, 3);
    assert.include(tripped.reason, "thrash circuit breaker");
    assert.match(tripped.reason, /\[input=[0-9a-f]{12}\]/u);
    assert.match(tripped.errorSignature ?? "", /\[input=[0-9a-f]{64}\]/u);
  });

  it("counts parallel calls from one model step as a single attempt", () => {
    const state = makeRunLoopGuardState({ role: "interactive" });
    const capacityFull = {
      isError: true,
      content: [{ type: "text", text: '{"code":"repo_capacity_full","message":"11/4 active"}' }],
    };
    const step = (stepId: string, id: string) =>
      stepRunLoopGuard(state, {
        event: makeDynamicToolItem({
          id,
          toolName: "mcp__t3-code__t3_thread_launch",
          status: "failed",
          output: capacityFull,
          providerStepId: stepId,
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      });

    for (const id of ["p:1", "p:2", "p:3", "p:4"]) {
      assert.isNull(step("msg:1", id));
    }
    assert.deepEqual(
      [...state.failuresBySignature.values()].map(({ count }) => count),
      [1],
    );

    assert.isNull(step("msg:2", "r:1"));
    const tripped = step("msg:3", "r:2");
    assert.isNotNull(tripped);
    assert.equal(tripped.code, "thrash_circuit_breaker");
    assert.equal(tripped.observedCount, 3);
  });

  it("still counts each identical failure that carries no model step", () => {
    const state = makeRunLoopGuardState({ role: "interactive" });
    const step = (id: string) =>
      stepRunLoopGuard(state, {
        event: makeDynamicToolItem({
          id,
          toolName: "t3.query",
          status: "failed",
          output: { isError: true, content: [{ type: "text", text: "ECONNREFUSED" }] },
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      });

    assert.isNull(step("c:1"));
    assert.isNull(step("c:2"));
    assert.equal(step("c:3")?.code, "thrash_circuit_breaker");
  });

  const toolFailures: ReadonlyArray<{
    kind: string;
    item: (input: string) => ToolFailureItem;
  }> = [
    {
      kind: "web search",
      item: (input: string) => ({
        type: "web_search",
        title: "Searched files",
        patterns: [`https://example.test/${input}`],
      }),
    },
    {
      kind: "file search without a preview",
      item: (input: string) => ({
        type: "file_search",
        title: "Searched files",
        pattern: input,
      }),
    },
    {
      kind: "file search with a preview",
      item: (input: string) => ({
        type: "file_search",
        title: "Searched files",
        pattern: input,
        results: [{ fileName: ".", preview: "Search service unavailable" }],
      }),
    },
    {
      kind: "Codex dynamic tool",
      item: (input: string) => ({
        type: "dynamic_tool",
        toolName: "t3-code.link_issue",
        input: { issue: Number(input) },
        output: {
          isError: true,
          content: [
            {
              type: "text",
              text: "Issue operation detail failed: Azure DevOps could not find the requested work item.",
            },
          ],
        },
      }),
    },
    {
      kind: "MCP tool",
      item: (input: string) => ({
        type: "dynamic_tool",
        toolName: "workspace.read_file",
        input: { path: `/tmp/${input}/document.txt` },
        output: { isError: true, content: [{ type: "text", text: "Permission denied" }] },
      }),
    },
    {
      kind: "command execution",
      item: (input: string) => ({
        type: "command_execution",
        input: `cat /tmp/${input}/document.txt`,
        exitCode: 1,
        output: "Permission denied",
      }),
    },
    {
      kind: "file change",
      item: (input: string) => ({
        type: "file_change",
        fileName: "document.txt",
        newStr: input,
      }),
    },
    {
      kind: "subagent",
      item: (input: string) => ({
        type: "subagent",
        subagentId: NodeId.make("subagent:guard"),
        origin: "provider_native",
        driver,
        providerInstanceId: ProviderInstanceId.make("codex"),
        childThreadId: null,
        prompt: `Review work item ${input}`,
        result: "Permission denied",
      }),
    },
  ];

  function runFailedCalls(items: readonly ToolFailureItem[], stepIds?: readonly string[]) {
    const state = makeRunLoopGuardState({ role: "delegated" });
    const decisions = items.map((item, index) =>
      stepRunLoopGuard(state, {
        event: {
          type: "turn_item.updated",
          driver,
          turnItem: {
            ...failedCall,
            id: TurnItemId.make(`failure:${index}`),
            ordinal: index + 1,
            providerStepId: stepIds?.[index] ?? `step:${index}`,
            ...item,
          },
        },
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    return { decisions, state };
  }

  describe.each(toolFailures)("$kind", ({ item }) => {
    it("keeps three distinct inputs with the same error from tripping the breaker", () => {
      const { decisions, state } = runFailedCalls(["11886", "11995", "10824"].map(item));
      assert.deepEqual(decisions, [null, null, null]);
      assert.equal(state.failuresBySignature.size, 3);
    });

    it("trips the breaker on the third failure with the same input and error", () => {
      const { decisions } = runFailedCalls(["11886", "11886", "11886"].map(item));
      assert.isNull(decisions[0]);
      assert.isNull(decisions[1]);
      assert.equal(decisions[2]?.code, "thrash_circuit_breaker");
    });
  });

  it("recognizes equivalent nested MCP arguments with different key order", () => {
    const common = {
      type: "dynamic_tool" as const,
      toolName: "workspace.search",
      output: { error: "Permission denied" },
    };
    const first = {
      ...common,
      input: { query: { text: "src", filters: ["ts", "tsx"] }, limit: 5 },
    };
    const second = {
      ...common,
      input: { limit: 5, query: { filters: ["ts", "tsx"], text: "src" } },
    };
    assert.equal(
      runFailedCalls([first, second, first]).decisions[2]?.code,
      "thrash_circuit_breaker",
    );
  });

  const missingInputFailures: readonly ToolFailureItem[] = [
    { type: "command_execution", input: "" },
    { type: "dynamic_tool", toolName: "workspace.search", input: null },
    { type: "file_change", fileName: "File change" },
    { type: "file_search" },
    { type: "web_search", patterns: [], title: null },
    {
      type: "subagent",
      subagentId: NodeId.make("subagent:guard"),
      origin: "provider_native",
      driver,
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "",
      result: "Permission denied",
    },
  ];

  it.each(missingInputFailures)("counts failed $type calls without reported input", (item) => {
    const { decisions } = runFailedCalls([item, item, item]);
    assert.isNull(decisions[0]);
    assert.isNull(decisions[1]);
    assert.equal(decisions[2]?.code, "thrash_circuit_breaker");
  });

  it("counts failed calls even when the arguments cannot be serialized", () => {
    const item = { type: "dynamic_tool" as const, toolName: "workspace.search", input: 1n };
    assert.equal(runFailedCalls([item, item, item]).decisions[2]?.code, "thrash_circuit_breaker");
  });

  it("uses the normalized title to distinguish otherwise unreported call inputs", () => {
    const { decisions } = runFailedCalls(
      [
        "Search latest news",
        "Search flight times",
        " SEARCH LATEST NEWS ",
        "Search latest news",
      ].map((title) => ({ type: "web_search", title })),
    );
    assert.deepEqual(decisions.slice(0, 3), [null, null, null]);
    assert.match(decisions[3]?.reason ?? "", /\[title=[0-9a-f]{12}\]/u);
  });

  const issueFailure = (id: number) => ({
    type: "dynamic_tool" as const,
    toolName: "t3-code.link_issue",
    input: { issue: id },
    output: { error: "Work item could not be found" },
  });

  it("counts alternating retries separately up to the threshold for either input", () => {
    const { decisions } = runFailedCalls([1, 2, 1, 2, 1].map(issueFailure));
    assert.deepEqual(decisions.slice(0, 4), [null, null, null, null]);
    assert.equal(decisions[4]?.code, "thrash_circuit_breaker");
  });

  it("counts each retried parallel batch once per input even when replies interleave", () => {
    const { decisions } = runFailedCalls([1, 2, 1, 1, 2, 1, 1].map(issueFailure), [
      "step:1",
      "step:1",
      "step:2",
      "step:1",
      "step:2",
      "step:2",
      "step:3",
    ]);
    assert.deepEqual(decisions.slice(0, 6), [null, null, null, null, null, null]);
    assert.equal(decisions[6]?.code, "thrash_circuit_breaker");
  });

  it("keeps the same file search pattern in different folders separate", () => {
    const { decisions } = runFailedCalls(
      ["src", "tests", "docs"].map((folder) => ({
        type: "file_search",
        title: `Searched *.ts in ${folder}`,
        pattern: "*.ts",
      })),
    );
    assert.deepEqual(decisions, [null, null, null]);
  });

  it("bounds tracked failures and retains recently retried inputs", () => {
    const { decisions, state } = runFailedCalls(
      [1, ...Array.from({ length: 63 }, (_, index) => index + 2), 1, 65, 1].map(issueFailure),
    );
    assert.equal(state.failuresBySignature.size, 64);
    assert.isTrue(decisions.slice(0, -1).every((decision) => decision === null));
    assert.equal(decisions.at(-1)?.code, "thrash_circuit_breaker");
  });

  it("clears all tracked errors on successful tools or completed root turns", () => {
    const state = makeRunLoopGuardState({ role: "scheduled" });

    for (const [id, message] of [
      ["d:1", "ECONNREFUSED 127.0.0.1:5432"],
      ["d:2", "ECONNREFUSED 127.0.0.1:5432"],
      ["d:3", "TypeError: cannot read properties of undefined"],
      ["d:4", "TypeError: cannot read properties of undefined"],
    ] as const) {
      assert.isNull(
        stepRunLoopGuard(state, {
          event: makeDynamicToolItem({
            id,
            toolName: "t3.query",
            output: { isError: true, content: [{ type: "text", text: message }] },
          }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }
    assert.deepEqual(
      [...state.failuresBySignature.values()].map(({ count }) => count),
      [2, 2],
    );

    // Intervening successful tool call resets counter to 0.
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({ id: "ok:1", status: "completed", exitCode: 0, output: "ok" }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.equal(state.failuresBySignature.size, 0);

    // Two more identical errors + completed root turn -> counter resets cleanly again.
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({
          id: "d:5",
          status: "failed",
          exitCode: 1,
          output: "timeout contacting server",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({
          id: "d:6",
          status: "failed",
          exitCode: 1,
          output: "timeout contacting server",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeTurnEvent({ turnId: "turn:done", status: "completed" }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.equal(state.failuresBySignature.size, 0);
    assert.isNull(
      stepRunLoopGuard(state, {
        event: makeCommandItem({
          id: "d:7",
          status: "failed",
          exitCode: 1,
          output: "timeout contacting server",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.deepEqual(
      [...state.failuresBySignature.values()].map(({ count }) => count),
      [1],
    );
    assert.isNull(state.abortedDecision);
  });

  it("enforces per-role turn and tool-call caps without triggering prematurely on interactive runs", () => {
    const customSettings = {
      ...DEFAULT_RUN_LOOP_GUARD_SETTINGS,
      limits: {
        ...DEFAULT_RUN_LOOP_GUARD_SETTINGS.limits,
        scheduled: { maxTurns: 2, maxToolCalls: 3 },
      },
    };
    const scheduled = makeRunLoopGuardState({ role: "scheduled", settings: customSettings });
    const interactive = makeRunLoopGuardState({ role: "interactive", settings: customSettings });

    // Running -> completed for the same tool call counts once; 4th distinct tool call aborts scheduled.
    for (let index = 1; index <= 3; index++) {
      assert.isNull(
        stepRunLoopGuard(scheduled, {
          event: makeCommandItem({ id: `cmd:${index}`, status: "running" }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
      assert.isNull(
        stepRunLoopGuard(scheduled, {
          event: makeCommandItem({ id: `cmd:${index}`, status: "completed", exitCode: 0 }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
      assert.isNull(
        stepRunLoopGuard(interactive, {
          event: makeCommandItem({ id: `cmd:${index}`, status: "completed", exitCode: 0 }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }

    const fourthScheduled = stepRunLoopGuard(scheduled, {
      event: makeCommandItem({ id: "cmd:4", status: "running" }),
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      rootProviderThreadId,
    });
    assert.isNotNull(fourthScheduled);
    assert.equal(fourthScheduled.code, "tool_call_cap_exceeded");
    assert.equal(fourthScheduled.observedCount, 4);
    assert.equal(fourthScheduled.limit, 3);
    assert.include(fourthScheduled.reason, "scheduled tool-call cap: 4/3");

    assert.isNull(
      stepRunLoopGuard(interactive, {
        event: makeCommandItem({ id: "cmd:4", status: "completed", exitCode: 0 }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );

    // Root turn cap ignores native child turns and aborts on maxTurns + 1 root turn.
    const turnCapped = makeRunLoopGuardState({ role: "scheduled", settings: customSettings });
    assert.isNull(
      stepRunLoopGuard(turnCapped, {
        event: makeTurnEvent({ turnId: "t1", status: "completed" }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.isNull(
      stepRunLoopGuard(turnCapped, {
        event: makeTurnEvent({
          turnId: "child-t1",
          status: "running",
          providerThreadId: ProviderThreadId.make("provider-thread:child"),
          runAttemptId: null,
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.isNull(
      stepRunLoopGuard(turnCapped, {
        event: makeTurnEvent({ turnId: "t2", status: "running" }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    const turnTripped = stepRunLoopGuard(turnCapped, {
      event: makeTurnEvent({ turnId: "t3", status: "running" }),
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      rootProviderThreadId,
    });
    assert.isNotNull(turnTripped);
    assert.equal(turnTripped.code, "turn_cap_exceeded");
    assert.equal(turnTripped.observedCount, 3);
    assert.equal(turnTripped.limit, 2);
  });

  it.each([
    { name: "repeated successful polling", limit: 1_000, distinctThrough: 0 },
    { name: "a repetitive tail after earlier progress", limit: 1_000, distinctThrough: 949 },
    { name: "a stall after productive work", limit: 2_000, distinctThrough: 1_000 },
    { name: "a configured hard limit", limit: 5, distinctThrough: 5, hardLimit: 5 },
    {
      name: "a hard limit just after renewal",
      limit: 1_003,
      distinctThrough: 950,
      hardLimit: 1_003,
    },
    { name: "the default hard limit", limit: 10_000, distinctThrough: 10_000 },
  ])(
    "still stops interactive work at $limit calls for $name",
    ({ limit, distinctThrough, hardLimit }) => {
      const defaults = DEFAULT_RUN_LOOP_GUARD_SETTINGS;
      const state = makeRunLoopGuardState({
        role: "interactive",
        settings:
          hardLimit === undefined
            ? defaults
            : {
                ...defaults,
                limits: {
                  ...defaults.limits,
                  interactive: { ...defaults.limits.interactive, maxToolCalls: hardLimit },
                },
              },
      });
      const step = (index: number) =>
        stepRunLoopGuard(state, {
          event: makeCommandItem({
            id: `tool:${index}`,
            command: index <= distinctThrough ? `echo ${index}` : "git status",
            exitCode: 0,
          }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        });
      for (let index = 1; index <= limit; index++) assert.isNull(step(index));
      const decision = step(limit + 1);
      assert.isNotNull(decision);
      assert.deepInclude(decision, {
        code: "tool_call_cap_exceeded",
        limit,
        observedCount: limit + 1,
      });
    },
  );

  it("counts only distinct successful inputs in the last 100 launched calls", () => {
    const state = makeRunLoopGuardState({ role: "interactive" });
    const step = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      stepRunLoopGuard(state, {
        event,
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      });
    for (let index = 1; index <= 1_000; index++) {
      const id = `cmd:${index}`;
      assert.isNull(step(makeCommandItem({ id, status: "running" })));
      if (index > 900) {
        const result = makeCommandItem({
          id,
          command: `echo ${index}`,
          exitCode: index > 950 ? 1 : 0,
        });
        assert.isNull(step(result));
        assert.isNull(step(result));
      }
    }
    assert.isNull(step(makeCommandItem({ id: "cmd:1", command: "late result" })));
    const stop = step(makeCommandItem({ id: "cmd:1001", status: "running" }));
    assert.equal(stop?.code, "tool_call_cap_exceeded");
    assert.include(stop?.reason, "50 of the last 100");
    assert.include(stop?.reason, "50 failed");
  });

  it("renews interactive progress across in-flight parallel calls and still pauses stalled hanging batches", () => {
    const parallel = makeRunLoopGuardState({ role: "interactive" });
    const stepParallel = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      stepRunLoopGuard(parallel, {
        event,
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      });
    // 940 settled distinct calls followed by 60 still-running calls should renew at 1,001.
    for (let index = 1; index <= 940; index++) {
      assert.isNull(
        stepParallel(makeCommandItem({ id: `par:${index}`, command: `echo ${index}` })),
      );
    }
    for (let index = 941; index <= 1_000; index++) {
      assert.isNull(
        stepParallel(
          makeCommandItem({ id: `par:${index}`, status: "running", command: `echo ${index}` }),
        ),
      );
    }
    assert.isNull(stepParallel(makeCommandItem({ id: "par:1001", status: "running" })));
    assert.equal(parallel.nextToolCheck, 2_000);
    // Late settlements from the prior window must not pollute the renewed window.
    for (let index = 941; index <= 1_000; index++) {
      assert.isNull(
        stepParallel(makeCommandItem({ id: `par:${index}`, command: `echo ${index}` })),
      );
    }
    assert.equal(parallel.settledInWindow, 0);
    assert.lengthOf(parallel.recentSettled, 0);

    // 60 settled calls followed by 940 hanging calls must pause instead of renewing forever.
    const hanging = makeRunLoopGuardState({ role: "interactive" });
    const stepHanging = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      stepRunLoopGuard(hanging, {
        event,
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      });
    for (let index = 1; index <= 60; index++) {
      assert.isNull(
        stepHanging(makeCommandItem({ id: `hang:${index}`, command: `echo ${index}` })),
      );
    }
    for (let index = 61; index <= 1_000; index++) {
      assert.isNull(stepHanging(makeCommandItem({ id: `hang:${index}`, status: "running" })));
    }
    const paused = stepHanging(makeCommandItem({ id: "hang:1001", status: "running" }));
    assert.equal(paused?.code, "tool_call_cap_exceeded");
    assert.include(paused?.reason, "Only 60 of the last 1000 calls settled");
  });

  it("excludes inherited background tool items from another run on the same thread", () => {
    const priorRunId = RunId.make("run:prior");
    const capped = makeRunLoopGuardState({
      role: "interactive",
      settings: {
        ...DEFAULT_RUN_LOOP_GUARD_SETTINGS,
        limits: {
          ...DEFAULT_RUN_LOOP_GUARD_SETTINGS.limits,
          interactive: { maxTurns: 100, maxToolCalls: 1 },
        },
      },
    });
    const priorCompleted = makeCommandItem({ id: "bg:prior", command: "sleep 1", exitCode: 0 });
    const priorEvent: ProviderAdapter.ProviderAdapterV2Event = {
      ...priorCompleted,
      turnItem: { ...priorCompleted.turnItem, runId: priorRunId },
    };
    assert.isNull(
      stepRunLoopGuard(capped, {
        event: priorEvent,
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.equal(capped.toolCallPositions.size, 0);
    assert.isNull(
      stepRunLoopGuard(capped, {
        event: makeCommandItem({ id: "cur:1", command: "echo own", exitCode: 0 }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.equal(capped.toolCallPositions.size, 1);

    // An inherited success from run A between run B's 2nd and 3rd identical failure must not reset thrash.
    const thrash = makeRunLoopGuardState({ role: "interactive" });
    const stepThrash = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      stepRunLoopGuard(thrash, {
        event,
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      });
    assert.isNull(
      stepThrash(makeCommandItem({ id: "b:1", status: "failed", exitCode: 1, output: "EACCES" })),
    );
    assert.isNull(
      stepThrash(makeCommandItem({ id: "b:2", status: "failed", exitCode: 1, output: "EACCES" })),
    );
    assert.isNull(stepThrash(priorEvent));
    const tripped = stepThrash(
      makeCommandItem({ id: "b:3", status: "failed", exitCode: 1, output: "EACCES" }),
    );
    assert.equal(tripped?.code, "thrash_circuit_breaker");
    assert.equal(tripped?.observedCount, 3);
  });

  it("preserves counts, hard ceiling, open items, and failure streaks when seeded on turn adoption", () => {
    const state = makeRunLoopGuardState({ role: "interactive" });
    const adoptedItems = Array.from({ length: 9_990 }, (_, index) => {
      const event = makeCommandItem({
        id: `adopted:${index + 1}`,
        command: `echo ${index + 1}`,
        exitCode: 0,
      });
      return { ...event.turnItem, ordinal: index + 1 };
    });
    seedRunLoopGuardState(state, {
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      providerTurns: [makeTurnEvent({ turnId: "adopted:turn", status: "running" }).providerTurn],
      turnItems: adoptedItems,
    });
    assert.equal(state.toolCallPositions.size, 9_990);
    assert.equal(state.nextToolCheck, 10_000);
    for (let index = 9_991; index <= 10_000; index++) {
      assert.isNull(
        stepRunLoopGuard(state, {
          event: makeCommandItem({ id: `adopted:${index}`, command: `echo ${index}` }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }
    const hardStop = stepRunLoopGuard(state, {
      event: makeCommandItem({ id: "adopted:10001", command: "echo 10001" }),
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      rootProviderThreadId,
    });
    assert.deepInclude(hardStop, {
      code: "tool_call_cap_exceeded",
      limit: 10_000,
      observedCount: 10_001,
    });

    // Open adopted calls settle without double-counting, and active turn failures carry across adoption.
    const adoptedThrash = makeRunLoopGuardState({
      role: "interactive",
      settings: {
        ...DEFAULT_RUN_LOOP_GUARD_SETTINGS,
        limits: {
          ...DEFAULT_RUN_LOOP_GUARD_SETTINGS.limits,
          interactive: { maxTurns: 100, maxToolCalls: 3 },
        },
      },
    });
    const completedTurn = makeTurnEvent({
      turnId: "turn:completed",
      status: "completed",
    }).providerTurn;
    const runningTurn = makeTurnEvent({ turnId: "turn:running", status: "running" }).providerTurn;
    const priorTurnFailure = {
      ...makeCommandItem({ id: "old:err", status: "failed", exitCode: 1, output: "EACCES" })
        .turnItem,
      providerTurnId: completedTurn.id,
      ordinal: 1,
    };
    const activeFail1 = {
      ...makeCommandItem({ id: "live:err1", status: "failed", exitCode: 1, output: "EACCES" })
        .turnItem,
      providerTurnId: runningTurn.id,
      ordinal: 2,
    };
    const activeOpen = {
      ...makeCommandItem({ id: "live:err2", status: "running", command: "npm test" }).turnItem,
      providerTurnId: runningTurn.id,
      ordinal: 3,
    };
    seedRunLoopGuardState(adoptedThrash, {
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      providerTurns: [completedTurn, runningTurn],
      turnItems: [priorTurnFailure, activeFail1, activeOpen],
    });
    assert.equal(adoptedThrash.toolCallPositions.size, 3);
    // Settling the already-adopted open item must not trip the 3-call cap and increments thrash to 2.
    assert.isNull(
      stepRunLoopGuard(adoptedThrash, {
        event: makeCommandItem({
          id: "live:err2",
          status: "failed",
          exitCode: 1,
          output: "EACCES",
        }),
        attemptId,
        rootThreadId: threadId,
        rootRunId: runId,
        rootProviderThreadId,
      }),
    );
    assert.equal(adoptedThrash.toolCallPositions.size, 3);
    assert.deepEqual(
      [...adoptedThrash.failuresBySignature.values()].map(({ count }) => count),
      [2],
    );
  });

  it("respects enabled and thrashBreakerEnabled toggles", () => {
    const disabledAll = makeRunLoopGuardState({
      role: "maintenance",
      settings: {
        ...DEFAULT_RUN_LOOP_GUARD_SETTINGS,
        enabled: false,
        limits: {
          ...DEFAULT_RUN_LOOP_GUARD_SETTINGS.limits,
          maintenance: { maxTurns: 1, maxToolCalls: 1 },
        },
      },
    });
    for (let index = 1; index <= 4; index++) {
      assert.isNull(
        stepRunLoopGuard(disabledAll, {
          event: makeCommandItem({
            id: `off:${index}`,
            status: "failed",
            exitCode: 1,
            output: "same error",
          }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }

    const thrashOffOnly = makeRunLoopGuardState({
      role: "scheduled",
      settings: {
        ...DEFAULT_RUN_LOOP_GUARD_SETTINGS,
        enabled: true,
        thrashBreakerEnabled: false,
        limits: {
          ...DEFAULT_RUN_LOOP_GUARD_SETTINGS.limits,
          scheduled: { maxTurns: 5, maxToolCalls: 3 },
        },
      },
    });
    for (let index = 1; index <= 3; index++) {
      assert.isNull(
        stepRunLoopGuard(thrashOffOnly, {
          event: makeCommandItem({
            id: `to:${index}`,
            status: "failed",
            exitCode: 1,
            output: "same error",
          }),
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }
    const fourthHitsCap = stepRunLoopGuard(thrashOffOnly, {
      event: makeCommandItem({ id: "to:4", status: "failed", exitCode: 1, output: "same error" }),
      attemptId,
      rootThreadId: threadId,
      rootRunId: runId,
      rootProviderThreadId,
    });
    assert.equal(fourthHitsCap?.code, "tool_call_cap_exceeded");
  });

  it("ignores child-thread turn items projected from subagents", () => {
    const state = makeRunLoopGuardState({
      role: "interactive",
      settings: {
        ...DEFAULT_RUN_LOOP_GUARD_SETTINGS,
        limits: {
          ...DEFAULT_RUN_LOOP_GUARD_SETTINGS.limits,
          interactive: { maxTurns: 100, maxToolCalls: 2 },
        },
      },
    });
    const childThreadId = ThreadId.make("thread:guard-child");
    for (let i = 1; i <= 4; i++) {
      const ev = makeCommandItem({
        id: `child-cmd-${i}`,
        status: "failed",
        exitCode: 1,
        output: "Permission denied",
      });
      const childEvent: ProviderAdapter.ProviderAdapterV2Event =
        ev.type === "turn_item.updated" && ev.turnItem.type === "command_execution"
          ? {
              ...ev,
              turnItem: {
                ...ev.turnItem,
                threadId: childThreadId,
                runId: null,
                providerThreadId: null,
                providerTurnId: null,
              },
            }
          : ev;
      assert.isNull(
        stepRunLoopGuard(state, {
          event: childEvent,
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }
    assert.strictEqual(state.toolCallPositions.size, 0);
    assert.strictEqual(state.failuresBySignature.size, 0);
  });

  it("distinguishes failed file_search items by error preview rather than generic title", () => {
    const state = makeRunLoopGuardState({ role: "interactive" });
    const errors = [
      "rg: /a: No such file or directory (os error 2)",
      "rg: /b: Operation not permitted (os error 1)",
      "rg: /c: Permission denied (os error 13)",
    ];
    for (const [idx, preview] of errors.entries()) {
      const event: ProviderAdapter.ProviderAdapterV2Event = {
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: TurnItemId.make(`search-${idx}`),
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: rootProviderThreadId,
          providerTurnId: rootProviderTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: idx + 1,
          status: "failed",
          title: "Search files",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "file_search",
          pattern: "**/*",
          results: [{ fileName: ".", preview }],
        },
      };
      assert.isNull(
        stepRunLoopGuard(state, {
          event,
          attemptId,
          rootThreadId: threadId,
          rootRunId: runId,
          rootProviderThreadId,
        }),
      );
    }
    assert.strictEqual(state.failuresBySignature.size, 3);
  });

  it("does not extract an error signature for clean rg/grep no-match exit 1", () => {
    const cleanSearch = makeCommandItem({
      id: "rg-no-match",
      command: 'rg -n "missing" src/',
      exitCode: 1,
      output: "Command exited with code 1.\n\nNo output from the command.",
    });
    assert.isUndefined(extractToolItemErrorSignature(cleanSearch.turnItem));

    const brokenSearch = makeCommandItem({
      id: "rg-error",
      command: 'rg -n "[bad" src/',
      exitCode: 1,
      output: "rg: regex parse error",
    });
    assert.isDefined(extractToolItemErrorSignature(brokenSearch.turnItem));
  });
});
