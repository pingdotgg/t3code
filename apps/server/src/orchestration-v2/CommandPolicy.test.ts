import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { CursorProviderCapabilitiesV2 } from "@t3tools/provider-cursor/testing";
import * as CommandPolicy from "./CommandPolicy.ts";

const commandId = CommandId.make("command-policy-test");
const threadId = ThreadId.make("command-policy-thread");
const activeRunId = RunId.make("command-policy-active-run");
const activeAttemptId = RunAttemptId.make("command-policy-active-attempt");
const userMessageId = MessageId.make("command-policy-user-message");

const baseCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;

function capabilities(
  override: (current: OrchestrationV2ProviderCapabilities) => OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderCapabilities {
  return override(baseCapabilities);
}

function dispatchProjection(
  sessionCapabilities?: OrchestrationV2ProviderCapabilities,
): OrchestrationV2ThreadProjection {
  const providerThreadId = ProviderThreadId.make("command-policy-provider-thread");
  const providerSessionId = ProviderSessionId.make("command-policy-provider-session");
  return {
    runs:
      sessionCapabilities === undefined
        ? []
        : [
            {
              id: activeRunId,
              status: "running",
              providerThreadId,
              activeAttemptId,
              userMessageId,
            },
          ],
    messages: [{ id: userMessageId, text: "first", attachments: [] }],
    providerThreads:
      sessionCapabilities === undefined ? [] : [{ id: providerThreadId, providerSessionId }],
    providerSessions:
      sessionCapabilities === undefined
        ? []
        : [{ id: providerSessionId, capabilities: sessionCapabilities }],
    providerTurns:
      sessionCapabilities === undefined
        ? []
        : [{ runAttemptId: activeAttemptId, status: "running" }],
  } as unknown as OrchestrationV2ThreadProjection;
}

it("resolves automatic message delivery from authoritative provider capabilities", () => {
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "start_immediately" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(baseCapabilities),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: true,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      dispatchProjection(
        capabilities((current) => ({
          ...current,
          turns: {
            ...current.turns,
            supportsActiveSteering: false,
            supportsQueuedMessages: false,
            supportsSteeringByInterruptRestart: true,
          },
        })),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

it.each(["preparing"] as const)(
  "queues an automatic message while the handoff run is %s",
  (status) => {
    const projection = dispatchProjection(baseCapabilities);
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        { ...projection, runs: projection.runs.map((run) => ({ ...run, status })) },
        { type: "start_immediately" },
        "auto",
      ),
      { type: "queue_after_active" },
    );
  },
);

it.each([
  ["has completed", [{ runAttemptId: activeAttemptId, status: "completed" }]],
  [
    "belongs to a previous attempt",
    [{ runAttemptId: RunAttemptId.make("previous-attempt"), status: "running" }],
  ],
])("queues only automatic delivery when the active run's provider turn %s", (_, providerTurns) => {
  const projection = {
    ...dispatchProjection(baseCapabilities),
    providerTurns,
  } as unknown as OrchestrationV2ThreadProjection;
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, { type: "start_immediately" }, "auto"),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, { type: "start_immediately" }, "steer"),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

// regression: #26695 an interrupt-restart steer cancels Copilot's background agents
it("queues a steer for a provider that cannot steer either way", () => {
  const projection = dispatchProjection(
    capabilities((current) => ({
      ...current,
      turns: {
        ...current.turns,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
    })),
  );
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        projection,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection, {
      type: "steer_active",
      targetRunId: RunId.make("command-policy-missing-run"),
    }),
    { type: "steer_active", targetRunId: RunId.make("command-policy-missing-run") },
  );
});

// regression: #32606 a slash command steered into a running turn replaced the task
it.each([
  ["/compact", { type: "queue_after_active" }],
  ["/home/me/x.ts fails", { type: "steer_active", targetRunId: activeRunId }],
] as const)("steers %j only when it is not a slash command", (text, expected) => {
  const projection = dispatchProjection(baseCapabilities);
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, {
        dispatchMode: { type: "start_immediately" },
        deliveryIntent,
        text,
        attachments: [],
      }),
      expected,
    );
  }
});

it.each(["/compact"])("queues a steer sent while %s runs", (text) => {
  const projection = dispatchProjection(baseCapabilities);
  const maintenance = {
    ...projection,
    messages: [{ id: userMessageId, text, attachments: [] }],
  } as unknown as OrchestrationV2ThreadProjection;
  for (const deliveryIntent of ["auto", "steer"] as const) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(
        maintenance,
        { type: "start_immediately" },
        deliveryIntent,
      ),
      { type: "queue_after_active" },
    );
  }
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(maintenance, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      maintenance,
      { type: "start_immediately" },
      "restart",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
});

// regression: #26841 an automatic wake steered into a run awaiting a human cancels its prompt
it.each([
  [
    "user_input",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:question"),
          nodeId: NodeId.make("node:active"),
          providerTurnId: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("command-policy-provider-session"),
          },
        },
      ],
    }),
  ],
  [
    "command approval",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:approval"),
          nodeId: NodeId.make("node:active"),
          providerTurnId: null,
          kind: "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("command-policy-provider-session"),
          },
        },
      ],
    }),
  ],
  [
    "secret_request",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      turnItems: [
        {
          id: TurnItemId.make("item:secret"),
          runId: activeRunId,
          type: "secret_request",
          status: "waiting",
          secretStatus: "pending",
        },
      ],
    }),
  ],
] as const)(
  "queues automatic wakes but allows explicit user messages while %s is pending",
  (_, withPendingRequest) => {
    const projection = withPendingRequest(
      dispatchProjection(baseCapabilities),
    ) as unknown as OrchestrationV2ThreadProjection;
    const automaticWakes = [
      {
        delegatedCompletion: {
          parentRunId: activeRunId,
          generation: 1,
          taskIds: [NodeId.make("task:child")],
        },
      },
      {
        notification: {
          source: { kind: "monitor" as const },
          outcome: "updated" as const,
          summary: "PR updated",
        },
      },
      {
        scheduledTaskId: ScheduledTaskId.make("scheduled:wake"),
      },
    ];
    for (const wake of automaticWakes) {
      assert.deepEqual(
        CommandPolicy.resolveMessageDispatch(projection, {
          dispatchMode: { type: "start_immediately" },
          deliveryIntent: "auto",
          text: "wake",
          attachments: [],
          ...wake,
        }),
        { type: "queue_after_active" },
      );
      assert.deepEqual(
        CommandPolicy.resolveMessageDispatch(projection, {
          dispatchMode: { type: "steer_active", targetRunId: activeRunId },
          text: "wake",
          attachments: [],
          ...wake,
        }),
        { type: "queue_after_active" },
      );
    }
    for (const deliveryIntent of ["auto", "steer"] as const) {
      assert.deepEqual(
        CommandPolicy.resolveMessageDispatch(projection, {
          dispatchMode: { type: "start_immediately" },
          deliveryIntent,
          text: "explicit user follow-up",
          attachments: [],
        }),
        { type: "steer_active", targetRunId: activeRunId },
      );
    }
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, {
        dispatchMode: { type: "steer_active", targetRunId: activeRunId },
        text: "explicit user steer",
        attachments: [],
      }),
      { type: "steer_active", targetRunId: activeRunId },
    );
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatch(projection, {
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "restart",
        text: "explicit user restart",
        attachments: [],
      }),
      { type: "restart_active", targetRunId: activeRunId },
    );
  },
);

it.each([
  [
    "dynamic_tool_call",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:tool"),
          nodeId: NodeId.make("node:active"),
          providerTurnId: null,
          kind: "dynamic_tool_call",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("command-policy-provider-session"),
          },
        },
      ],
    }),
  ],
  [
    "auth_refresh",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:auth"),
          nodeId: NodeId.make("node:active"),
          providerTurnId: null,
          kind: "auth_refresh",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("command-policy-provider-session"),
          },
        },
      ],
    }),
  ],
  [
    "async message user_input",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:async-question"),
          nodeId: NodeId.make("node:active"),
          providerTurnId: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
        },
      ],
    }),
  ],
  [
    "resolved user_input",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:resolved"),
          nodeId: NodeId.make("node:active"),
          providerTurnId: null,
          kind: "user_input",
          status: "resolved",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("command-policy-provider-session"),
          },
        },
      ],
    }),
  ],
  [
    "saved secret_request",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      turnItems: [
        {
          id: TurnItemId.make("item:secret-saved"),
          runId: activeRunId,
          type: "secret_request",
          status: "completed",
          secretStatus: "saved",
        },
      ],
    }),
  ],
  [
    "other run secret_request",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      turnItems: [
        {
          id: TurnItemId.make("item:secret-other"),
          runId: RunId.make("other-run"),
          type: "secret_request",
          status: "waiting",
          secretStatus: "pending",
        },
      ],
    }),
  ],
  [
    "other run runtimeRequest",
    (base: OrchestrationV2ThreadProjection) => ({
      ...base,
      nodes: [{ id: NodeId.make("node:other"), runId: RunId.make("other-run") }],
      runtimeRequests: [
        {
          id: RuntimeRequestId.make("req:other"),
          nodeId: NodeId.make("node:other"),
          providerTurnId: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("command-policy-provider-session"),
          },
        },
      ],
    }),
  ],
] as const)("still steers automatic wakes when only %s is present", (_, withNonBlockingRequest) => {
  const projection = withNonBlockingRequest(
    dispatchProjection(baseCapabilities),
  ) as unknown as OrchestrationV2ThreadProjection;
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatch(projection, {
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "auto",
      text: "wake",
      attachments: [],
      scheduledTaskId: ScheduledTaskId.make("scheduled:wake"),
    }),
    { type: "steer_active", targetRunId: activeRunId },
  );
});

const layer = it.layer(CommandPolicy.layer);

layer("CommandPolicyV2", (it) => {
  it.effect("falls back to portable context when Cursor cannot fork natively", () =>
    Effect.gen(function* () {
      const policy = yield* CommandPolicy.CommandPolicyV2;

      const result = yield* policy.decideForkExecution({
        commandId,
        threadId,
        providerInstanceId: ProviderInstanceId.make("cursor"),
        capabilities: CursorProviderCapabilitiesV2,
        sameProvider: true,
        hasStrongNativeSource: true,
        hasNativeTurnBoundary: false,
        sourceRunStatus: "completed",
        fromSpecificTurn: true,
        sourceBusy: false,
      });

      assert.equal(result, "portable_context");
    }),
  );

  it.effect.each([
    {
      provider: "codex",
      capabilities: CodexProviderCapabilitiesV2,
      hasNativeTurnBoundary: true,
      busyStrategy: "native_fork",
    },
    {
      provider: "codex without busy forks",
      capabilities: {
        ...CodexProviderCapabilitiesV2,
        threads: { ...CodexProviderCapabilitiesV2.threads, canForkWhileSourceRunning: undefined },
      },
      hasNativeTurnBoundary: true,
      busyStrategy: "portable_context",
    },
    {
      provider: "codex",
      capabilities: CodexProviderCapabilitiesV2,
      hasNativeTurnBoundary: false,
      busyStrategy: "portable_context",
    },
    {
      provider: "claudeAgent",
      capabilities: ClaudeProviderCapabilitiesV2,
      hasNativeTurnBoundary: false,
      busyStrategy: "native_fork",
    },
  ] satisfies ReadonlyArray<{
    provider: string;
    capabilities: OrchestrationV2ProviderCapabilities;
    hasNativeTurnBoundary: boolean;
    busyStrategy: CommandPolicy.ForkExecutionPolicyV2;
  }>)(
    "forks a busy $provider source with hasNativeTurnBoundary=$hasNativeTurnBoundary as $busyStrategy",
    ({ capabilities, hasNativeTurnBoundary, busyStrategy }) =>
      Effect.gen(function* () {
        const policy = yield* CommandPolicy.CommandPolicyV2;
        const decide = (sourceBusy: boolean) =>
          policy.decideForkExecution({
            commandId,
            threadId,
            providerInstanceId: ProviderInstanceId.make("custom-instance"),
            capabilities,
            sameProvider: true,
            hasStrongNativeSource: true,
            hasNativeTurnBoundary,
            sourceRunStatus: "completed",
            fromSpecificTurn: true,
            sourceBusy,
          });

        assert.equal(yield* decide(false), "native_fork");
        assert.equal(yield* decide(true), busyStrategy);
      }),
  );
});
