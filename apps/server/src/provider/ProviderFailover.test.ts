import { assert, describe, it } from "@effect/vitest";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

import {
  allBlockedNotice,
  carryReasoningEffort,
  type FailoverInstance,
  formatResetTime,
  planThreadFailover,
  planThreadSwitchBack,
} from "./ProviderFailover.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");
const claudeModel: ModelSelection = {
  instanceId: claude,
  model: "claude-opus-4-6",
  options: [{ id: "effort", value: "high" }],
};
const codexModel: ModelSelection = { instanceId: codex, model: "gpt-5.4" };
const reasoningDescriptor = {
  id: "reasoningEffort",
  label: "Reasoning",
  type: "select" as const,
  options: [
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
  ],
};
const instances: ReadonlyArray<FailoverInstance> = [claude, codex].map((instanceId) => ({
  instanceId,
  enabled: true,
  ready: true,
  supportsBotToolPolicy: false,
  defaultModel: instanceId === codex ? codexModel.model : claudeModel.model,
}));
const at = (iso: string) => DateTime.makeUnsafe(iso);

const run = (
  id: string,
  ordinal: number,
  modelSelection: ModelSelection,
  completedAt: string,
  status = "failed",
  userMessageId = `message-${id}`,
) =>
  ({
    id,
    ordinal,
    status,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    rootNodeId: `node-${id}`,
    userMessageId,
    requestedAt: at(completedAt),
    completedAt: at(completedAt),
  }) as never;
const limitItem = (runId: string, resetAt: string | null, completedAt: string) =>
  ({
    id: `error-${runId}`,
    type: "error",
    status: "failed",
    runId,
    nodeId: `node-${runId}`,
    ordinal: 1,
    updatedAt: at(completedAt),
    failure: {
      class: "usage_limit",
      message: "Claude usage limit reached.",
      code: null,
      retryable: null,
      resetAt,
    },
  }) as never;

const context = {
  instances,
  fallbacks: undefined,
  nameOf: (instanceId: string) => (instanceId === claude ? "Claude" : "Codex"),
  descriptorsOf: () => [reasoningDescriptor],
};

describe("planThreadFailover", () => {
  const resetAt = "2099-01-01T17:30:00.000Z";
  const records = {
    runs: [run("run-1", 1, claudeModel, "2026-12-15T12:00:00.000Z")],
    turnItems: [limitItem("run-1", resetAt, "2026-12-15T12:00:00.000Z")],
    messages: [{ id: "message-run-1", text: "Fix the flaky test" }],
  };
  const nowMs = Date.parse("2026-12-15T12:00:01.000Z");

  it("moves a limited thread to the next signed-in provider and resends the turn", () => {
    const plan = planThreadFailover({
      ...context,
      records,
      runId: "run-1",
      threadSelection: claudeModel,
      nowMs,
    });
    if (plan.type !== "switch") return assert.fail(`expected a switch, got ${plan.type}`);
    // Codex's default model, with the turn's reasoning effort carried over.
    assert.deepStrictEqual(plan.to, {
      ...codexModel,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    assert.strictEqual(plan.messageId, "thread-failover:run-1");
    assert.include(plan.text, "Fix the flaky test");
    assert.strictEqual(
      plan.notice,
      `Switched from Claude to Codex: usage limit until ${formatResetTime(Date.parse(resetAt))}.`,
    );
    assert.strictEqual(plan.switchBackAtMs, Date.parse(resetAt));
  });

  it("follows the configured fallback list and keeps its model and options", () => {
    const mini: ModelSelection = {
      instanceId: codex,
      model: "gpt-5.4-mini",
      options: [{ id: "reasoningEffort", value: "medium" }],
    };
    const plan = planThreadFailover({
      ...context,
      fallbacks: [mini],
      records,
      runId: "run-1",
      threadSelection: claudeModel,
      nowMs,
    });
    assert.deepStrictEqual(plan.type === "switch" ? plan.to : undefined, mini);
  });

  it("ignores a run that is not the thread's latest or did not hit a limit", () => {
    const later = {
      ...records,
      runs: [
        ...records.runs,
        run("run-2", 2, claudeModel, "2026-12-15T12:01:00.000Z", "completed"),
      ],
    };
    assert.strictEqual(
      planThreadFailover({
        ...context,
        records: later,
        runId: "run-1",
        threadSelection: claudeModel,
        nowMs,
      }).type,
      "none",
    );
    assert.strictEqual(
      planThreadFailover({
        ...context,
        records: { ...records, turnItems: [] },
        runId: "run-1",
        threadSelection: claudeModel,
        nowMs,
      }).type,
      "none",
    );
  });

  it("posts one message with the earliest reset when every provider is limited", () => {
    const codexReset = "2099-01-01T16:00:00.000Z";
    const plan = planThreadFailover({
      ...context,
      records: {
        runs: [
          run("run-1", 1, claudeModel, "2026-12-15T12:00:00.000Z"),
          run(
            "run-2",
            2,
            codexModel,
            "2026-12-15T12:01:00.000Z",
            "failed",
            "thread-failover:run-1",
          ),
        ],
        turnItems: [
          limitItem("run-1", resetAt, "2026-12-15T12:00:00.000Z"),
          limitItem("run-2", codexReset, "2026-12-15T12:01:00.000Z"),
        ],
        messages: [],
      },
      runId: "run-2",
      threadSelection: codexModel,
      nowMs,
    });
    assert.deepStrictEqual(plan, {
      type: "all_blocked",
      notice: allBlockedNotice(Date.parse(codexReset), undefined, "thread"),
    });
  });
});

describe("planThreadSwitchBack", () => {
  const afterFailover = (claudeReset: string) => ({
    runs: [
      run("run-1", 1, claudeModel, "2026-01-01T12:00:00.000Z"),
      run("run-2", 2, codexModel, "2026-01-01T12:05:00.000Z", "completed", "thread-failover:run-1"),
    ],
    turnItems: [limitItem("run-1", claudeReset, "2026-01-01T12:00:00.000Z")],
  });
  const claudeReset = "2026-01-01T13:00:00.000Z";

  it("returns to the thread's own model at the turn boundary after the reset", () => {
    assert.deepStrictEqual(
      planThreadSwitchBack({
        records: afterFailover(claudeReset),
        threadSelection: codexModel,
        nameOf: context.nameOf,
        nowMs: Date.parse("2026-01-01T13:00:01.000Z"),
      }),
      {
        type: "switch",
        to: claudeModel,
        afterRunId: "run-2",
        notice: "Switched back from Codex to Claude: its limit has reset.",
      },
    );
  });

  it("waits for the reset while the limit holds", () => {
    assert.deepStrictEqual(
      planThreadSwitchBack({
        records: afterFailover(claudeReset),
        threadSelection: codexModel,
        nameOf: context.nameOf,
        nowMs: Date.parse("2026-01-01T12:10:00.000Z"),
      }),
      { type: "wait", untilMs: Date.parse(claudeReset) },
    );
  });

  it("keeps a model the person picked by hand, and never switches mid-turn", () => {
    const nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    assert.strictEqual(
      planThreadSwitchBack({
        records: afterFailover(claudeReset),
        threadSelection: { instanceId: codex, model: "gpt-5.4-mini" },
        nameOf: context.nameOf,
        nowMs,
      }).type,
      "none",
    );
    const busy = afterFailover(claudeReset);
    assert.strictEqual(
      planThreadSwitchBack({
        records: {
          ...busy,
          runs: [
            ...busy.runs,
            {
              ...(run("run-3", 3, codexModel, "2026-06-01T00:00:00.000Z", "running") as object),
              completedAt: null,
            } as never,
          ],
        },
        threadSelection: codexModel,
        nameOf: context.nameOf,
        nowMs,
      }).type,
      "none",
    );
  });
});

describe("carryReasoningEffort", () => {
  const descriptors = [reasoningDescriptor];

  it("leaves the fallback alone when it lacks the level or sets its own", () => {
    assert.deepStrictEqual(
      carryReasoningEffort({
        from: { ...claudeModel, options: [{ id: "effort", value: "max" }] },
        to: codexModel,
        descriptors,
      }),
      codexModel,
    );
    const own: ModelSelection = {
      ...codexModel,
      options: [{ id: "reasoningEffort", value: "medium" }],
    };
    assert.deepStrictEqual(carryReasoningEffort({ from: claudeModel, to: own, descriptors }), own);
  });
});
