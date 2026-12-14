import { EnvironmentId } from "./baseSchemas.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpCreateThreadsInput,
  OrchestratorMcpSaveScheduledTaskInput,
  OrchestratorMcpScheduledTask,
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpThreadRun,
  OrchestratorMcpThreadWaitResult,
} from "./orchestratorMcp.ts";

import {
  ProviderWorkflowRounds,
  workflowParticipant,
  workflowTargetMismatch,
  workflowTargetRank,
} from "./providerWorkflow.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

const decodeCreateThreads = Schema.decodeUnknownSync(OrchestratorMcpCreateThreadsInput);
const decodeWorkflowRounds = Schema.decodeSync(ProviderWorkflowRounds);
const decodeScheduledTask = Schema.decodeUnknownSync(OrchestratorMcpScheduledTask);
const decodeDelegateTaskInput = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskInput);

it("decodes a delegated worktree's full commit ID", () => {
  for (const worktreeCommit of ["a".repeat(40), "b".repeat(64)]) {
    expect(
      decodeDelegateTaskInput({ task: "Review this", isolation: "worktree", worktreeCommit }),
    ).toHaveProperty("worktreeCommit", worktreeCommit);
  }
  expect(() =>
    decodeDelegateTaskInput({
      task: "Review this",
      isolation: "worktree",
      worktreeCommit: "origin/main",
    }),
  ).toThrow();
});
const decodeDelegateTaskResult = Schema.decodeUnknownSync(OrchestratorMcpDelegateTaskResult);
const decodeThreadWaitResult = Schema.decodeUnknownSync(OrchestratorMcpThreadWaitResult);
const decodeCapabilitiesResult = Schema.decodeUnknownSync(OrchestratorMcpCapabilitiesResult);

describe("orchestrator MCP contracts", () => {
  it("keeps linked results with a newer Auto receipt and advertises the current receipt", () => {
    for (const { autoRoute } of [
      OrchestratorMcpDelegateTaskResult.fields,
      OrchestratorMcpThreadRun.fields,
    ]) {
      const result = Schema.Struct({ id: Schema.String, autoRoute });
      const read = Schema.decodeUnknownSync(result);
      expect(read({ id: "linked", autoRoute: { version: 2 } })).toStrictEqual({ id: "linked" });
      const { schema } = Schema.toJsonSchemaDocument(Schema.toCodecJson(result));
      expect(schema).toMatchObject({
        properties: {
          autoRoute: {
            anyOf: expect.arrayContaining([
              expect.objectContaining({
                required: expect.arrayContaining(["version", "driver", "reason", "model"]),
              }),
            ]),
          },
        },
      });
    }
  });

  it("keeps a peer's reasoning role and search when a forwarded capabilities result is decoded", () => {
    const result = decodeCapabilitiesResult({
      parentThreadId: null,
      inheritedProviderInstanceId: null,
      inheritedModel: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      search: "neon",
      providers: [
        {
          providerInstanceId: "antigravity_main",
          driverKind: "antigravity",
          displayName: null,
          models: [
            {
              id: "gemini-4-neon",
              options: [{ id: "thought_level", values: ["low", "high"], role: "reasoning" }],
            },
          ],
          canRunChildTask: true,
          canRunCrossProviderChildTask: true,
          constraints: [],
        },
      ],
      features: {
        appOwnedSubagents: true,
        asyncPolling: true,
        cancellation: true,
        batchThreadCreation: true,
        threadManagement: true,
        incrementalThreadRead: true,
        scheduledTasks: true,
        maxBatchThreads: 20,
      },
    });
    expect(result.search).toBe("neon");
    expect(result.providers[0]?.models[0]?.options?.[0]?.role).toBe("reasoning");
  });

  it("names the first field of a workflow target that a route fails", () => {
    const selection = {
      instanceId: ProviderInstanceId.make("local-account"),
      model: "large",
      options: [{ id: "depth", value: "deep" }],
    };
    const first = ProviderDriverKind.make("custom-a");
    const second = ProviderDriverKind.make("custom-b");
    const prior = new Map([["architect", first]]);
    const miss = (target: Parameters<typeof workflowTargetMismatch>[0], driver = first) =>
      workflowTargetMismatch(target, driver, selection, prior);
    expect(miss({ driverKind: second })).toBe("driverKind");
    expect(miss({ environmentId: EnvironmentId.make("peer") })).toBe("environmentId");
    expect(miss({ providerInstanceId: ProviderInstanceId.make("other") })).toBe(
      "providerInstanceId",
    );
    expect(miss({ model: "small" })).toBe("model");
    expect(miss({ options: [{ id: "depth", value: "shallow" }] })).toBe("options");
    expect(miss({ differentDriverFrom: ["architect"] })).toBe("differentDriverFrom");
    expect(miss({ differentDriverFrom: ["unaccepted"] }, second)).toBe("differentDriverFrom");
    expect(
      miss({ driverKind: second, differentDriverFrom: ["architect"] }, second),
    ).toBeUndefined();
  });

  it("keeps declared provider, effort, fallback and round requirements independent from the coordinator", () => {
    const rounds = decodeWorkflowRounds([
      {
        id: "design",
        participants: [
          {
            id: "architect",
            role: "design",
            targets: [
              { driverKind: "custom-a", model: "large", options: [{ id: "depth", value: "deep" }] },
            ],
          },
        ],
      },
      {
        id: "review",
        minimumDistinctDrivers: 1,
        participants: [
          {
            id: "independent",
            role: "review",
            targets: [
              { driverKind: "custom-b", differentDriverFrom: ["architect"] },
              { differentDriverFrom: ["architect"] },
            ],
          },
          { id: "optional", maySkip: true },
        ],
      },
    ]);
    const selection = { instanceId: ProviderInstanceId.make("local-account"), model: "large" };
    const first = ProviderDriverKind.make("custom-a");
    const second = ProviderDriverKind.make("custom-b");
    const prior = new Map([["architect", first]]);
    const architect = workflowParticipant(rounds, "architect")!;
    const reviewer = workflowParticipant(rounds, "independent")!;
    expect(workflowTargetRank(architect, first, selection, prior)).toBeNull();
    expect(
      workflowTargetRank(
        architect,
        first,
        { ...selection, options: [{ id: "depth", value: "deep" }] },
        prior,
      ),
    ).toBe(0);
    expect(
      workflowTargetRank(
        { id: "local", targets: [{ providerInstanceId: selection.instanceId }] },
        first,
        selection,
        prior,
        EnvironmentId.make("peer"),
      ),
    ).toBeNull();
    expect(() =>
      decodeWorkflowRounds([{ id: "bad", participants: [{ id: "typo", targets: [{}] }] }]),
    ).toThrow();
    expect(workflowTargetRank(reviewer, first, selection, prior)).toBeNull();
    expect(workflowTargetRank(reviewer, second, selection, prior)).toBe(0);
    expect(
      workflowTargetRank(reviewer, ProviderDriverKind.make("fourth-adapter"), selection, prior),
    ).toBe(1);
    expect(workflowTargetRank(reviewer, second, selection, new Map())).toBeNull();
    // Legacy thinking_level and canonical thought_level alias symmetrically unless colliding.
    const legacySeat = {
      id: "ag-seat",
      targets: [{ options: [{ id: "thinking_level", value: "high" }] }],
    } as const;
    expect(
      workflowTargetRank(
        legacySeat,
        first,
        { ...selection, options: [{ id: "thought_level", value: "high" }] },
        prior,
      ),
    ).toBe(0);
    expect(
      workflowTargetRank(
        legacySeat,
        first,
        { ...selection, options: [{ id: "thought_level", value: "low" }] },
        prior,
      ),
    ).toBeNull();
    expect(
      workflowTargetRank(
        legacySeat,
        first,
        {
          ...selection,
          options: [
            { id: "thought_level", value: "high" },
            { id: "thinking_level", value: "low" },
          ],
        },
        prior,
      ),
    ).toBeNull();
    // Reverse direction (canonical target vs legacy runtime selection) and collision in target.options.
    expect(
      workflowTargetRank(
        { id: "canon-seat", targets: [{ options: [{ id: "thought_level", value: "high" }] }] },
        first,
        { ...selection, options: [{ id: "thinking_level", value: "high" }] },
        prior,
      ),
    ).toBe(0);
    expect(
      workflowTargetRank(
        {
          id: "colliding-seat",
          targets: [
            {
              options: [
                { id: "thought_level", value: "high" },
                { id: "thinking_level", value: "high" },
              ],
            },
          ],
        },
        first,
        { ...selection, options: [{ id: "thought_level", value: "high" }] },
        prior,
      ),
    ).toBeNull();
    const single = decodeDelegateTaskInput({
      task: "Review",
      workflowParticipation: {
        participant: "review",
        rounds: [{ id: "only", minimumDistinctDrivers: 1, participants: [{ id: "review" }] }],
      },
    });
    expect(single.workflowParticipation?.rounds).toHaveLength(1);
    expect(() =>
      decodeDelegateTaskInput({
        task: "Review",
        workflowParticipation: { participant: "missing", rounds },
      }),
    ).toThrow();
    expect(() =>
      decodeWorkflowRounds([
        { id: "invalid", minimumDistinctDrivers: 2, participants: [{ id: "solo" }] },
      ]),
    ).toThrow();
  });

  it("decodes cross-provider delegated task requests and durable results", () => {
    const request = decodeDelegateTaskInput({
      task: "Inspect the workspace and report the result.",
      target: {
        providerInstanceId: "claudeAgent",
        model: "claude-sonnet-4-6",
      },
      mode: "wait",
      timeoutMs: 5_000,
      clientRequestId: "delegate-1",
      runtimeMode: "inherit",
      interactionMode: "inherit",
    });
    const result = decodeDelegateTaskResult({
      taskId: "node-task-1",
      childThreadId: "thread-child-1",
      childRunId: "run-child-1",
      childNodeId: "node-task-1",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-sonnet-4-6",
      summary: "Workspace inspected.",
      resultContextTransferId: "context-transfer-result-1",
      latestTerminalRunId: "run-child-1",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Workspace inspected.",
      latestTerminalResultContextTransferId: "context-transfer-result-1",
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });

    expect(request.target?.providerInstanceId).toBe("claudeAgent");
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Workspace inspected.");
    expect(result.pendingApproval).toBeNull();
    const pendingApproval = {
      requestId: "request-approval-1",
      kind: "command",
      runId: "run-child-1",
    };
    expect(
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, input: { command: "private command" } },
      }).pendingApproval,
    ).toEqual(pendingApproval);
    expect(() =>
      decodeDelegateTaskResult({
        ...result,
        pendingApproval: { ...pendingApproval, kind: "user_input" },
      }),
    ).toThrow();
  });

  it("decodes a running-task next written by another version", () => {
    const next = "Completion wakes this thread, so end your turn. Do not wait on it or poll it.";
    expect(
      decodeThreadWaitResult({
        threadId: "thread-child-1",
        runId: "run-child-1",
        status: "running",
        timedOut: true,
        next,
      }).next,
    ).toBe(next);
  });
});

it.each(["First line\nsecond line", "First line second line", "x".repeat(301)])(
  "refuses a new review part reason that is not one short line: %j",
  (newReviewPart) => {
    const input = { task: "Review the diff.", role: "review", newReviewPart };
    expect(() => decodeDelegateTaskInput(input)).toThrow();
    expect(decodeDelegateTaskInput({ ...input, newReviewPart: "Split the migration." })).toEqual({
      ...input,
      newReviewPart: "Split the migration.",
    });
  },
);

it("preserves the review checkout and full commit in a delegation request", () => {
  const input = {
    task: "Review the candidate.",
    role: "review",
    reviewTarget: { path: "/work/candidate", head: "a".repeat(40) },
  };
  expect(decodeDelegateTaskInput(input)).toEqual(input);
  expect(() =>
    decodeDelegateTaskInput({ ...input, reviewTarget: { ...input.reviewTarget, head: "main" } }),
  ).toThrow();
});

it.each([
  {},
  { modelSelection: { instanceId: "codex", model: "astra" }, followsDefaultModel: false },
  {
    routingConstraints: {
      capabilityTier: "deep",
      minTier: "standard",
      excludeVendorFamily: "anthropic",
    },
  },
])("decodes scheduled tasks from old and current linked machines: %j", (modelFields) => {
  const task = {
    scheduledTaskId: "task-1",
    title: "Review",
    prompt: "Review changes",
    enabled: true,
    projectId: "project-1",
    boundThreadId: null,
    schedule: { type: "interval", everyMs: 1800000 },
    nextRunAt: null,
    lastRunStatus: "never",
    ...modelFields,
  };
  expect(decodeScheduledTask(task)).toEqual(task);
});

describe("scheduled task model selection input", () => {
  const decode = Schema.decodeUnknownSync(OrchestratorMcpSaveScheduledTaskInput);
  const base = { environmentId: "local", projectId: "project-1", prompt: "go" };

  it("accepts a canonical selection and optional routingConstraints", () => {
    expect(
      decode({ ...base, modelSelection: { instanceId: "codex", model: "gpt-5" } }).modelSelection,
    ).toEqual({ instanceId: "codex", model: "gpt-5" });
    expect(decode(base).routingConstraints).toBeUndefined();
    expect(decode({ ...base, routingConstraints: null }).routingConstraints).toBeNull();
    expect(
      decode({
        ...base,
        routingConstraints: {
          minTier: "deep",
          excludeVendorFamily: ["anthropic", "openai"],
        },
      }).routingConstraints,
    ).toEqual({
      minTier: "deep",
      excludeVendorFamily: ["anthropic", "openai"],
    });
    expect(() => decode({ ...base, routingConstraints: { capabilityTier: "ultra" } })).toThrow();
  });

  it.each([
    ["no provider identity", { model: "gpt-5" }],
    ["the legacy provider field alone", { provider: "codex", model: "gpt-5" }],
    ["a blank model", { instanceId: "codex", model: "  " }],
  ])("rejects %s", (_name, modelSelection) => {
    expect(() => decode({ ...base, modelSelection })).toThrow();
  });
});

describe("delegate_task declarative Auto routing constraints", () => {
  it("decodes capabilityTier, minTier, excludeVendorFamily, and degradedReason", () => {
    const withSingleExclude = decodeDelegateTaskInput({
      task: "Review the diff carefully.",
      auto: true,
      routing: {
        capabilityTier: "fast",
        minTier: "standard",
        excludeVendorFamily: "anthropic",
      },
    });
    expect(withSingleExclude.routing).toEqual({
      capabilityTier: "fast",
      minTier: "standard",
      excludeVendorFamily: "anthropic",
    });

    const withArrayExclude = decodeDelegateTaskInput({
      task: "Run a deep security audit.",
      auto: true,
      routing: {
        capabilityTier: "frontier",
        excludeVendorFamily: ["Anthropic", "OpenAI"],
      },
    });
    expect(withArrayExclude.routing).toEqual({
      capabilityTier: "frontier",
      excludeVendorFamily: ["Anthropic", "OpenAI"],
    });

    expect(() =>
      decodeDelegateTaskInput({
        task: "Check types.",
        auto: true,
        routing: { capabilityTier: "ultra" },
      }),
    ).toThrow();

    const degraded = decodeDelegateTaskResult({
      taskId: "node-task-2",
      childThreadId: "thread-child-2",
      childRunId: "run-child-2",
      childNodeId: "node-task-2",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-5",
      degradedReason: "no-dissimilar-provider-available",
      summary: "Done.",
      resultContextTransferId: null,
      latestTerminalRunId: "run-child-2",
      latestTerminalStatus: "completed",
      latestTerminalSummary: "Done.",
      latestTerminalResultContextTransferId: null,
      hasPendingQuestion: false,
      pendingApproval: null,
      waitTimedOut: false,
    });
    expect(degraded.degradedReason).toBe("no-dissimilar-provider-available");
  });
});

it("preserves work identity separately from a task's replacement scope and accepts older calls", () => {
  const identity = { workKey: "AB#9452", kind: "review", round: 2 };
  expect(
    decodeDelegateTaskInput({ task: "Check", scopeKey: "check-1", ...identity }),
  ).toMatchObject({ ...identity, scopeKey: "check-1" });
  expect(decodeCreateThreads({ threads: [identity, {}] }).threads).toEqual([identity, {}]);
  expect(decodeDelegateTaskInput({ task: "Check" }).workKey).toBeUndefined();
  for (const workKey of ["process:task:abc", "adhoc:thread-planning"]) {
    expect(decodeDelegateTaskInput({ task: "Check", workKey }).workKey).toBe(workKey);
  }
  for (const invalid of [
    { workKey: "AB#-1" },
    { workKey: "unstructured text" },
    { kind: "other" },
    { round: 0 },
    { round: 1.5 },
  ]) {
    expect(() => decodeDelegateTaskInput({ task: "Check", ...invalid })).toThrow();
  }
});
