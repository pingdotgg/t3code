import { assert, describe, it } from "@effect/vitest";
import {
  type ProviderReplayEntry,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import {
  acpRequestError,
  AcpScript,
  makeAcpContractDriver,
  makeFakeAcpRuntime,
} from "@t3tools/provider-acp/testing";
import { BobSettings } from "@t3tools/provider-bob/settings";
import {
  BOB_DRIVER_KIND,
  bobAcpArgs,
  bobAutoApproves,
  makeBobAdapter,
} from "@t3tools/provider-bob/testing";
import type {
  ProviderAdapterError,
  ProviderAdapterRuntimePolicy,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapter.testkit.ts";

const testLayer = AdapterHarness.testLayer();
const ENABLED_BOB_SETTINGS = Schema.decodeSync(BobSettings)({ enabled: true });

// Frames below are Bob Shell 2.1.0's own, recorded from `bob acp`, with the
// workspace path replaced by <workspace>. Where a frame is not recorded, the
// comment beside it says so.
const SESSION_ID = "8dc5960ab04f7f63c5cafa3da7b4bbb6";

const BOB_INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    _meta: { "bob/extensions": { version: 1 } },
    loadSession: true,
    sessionCapabilities: { list: {}, delete: {}, resume: {}, close: {} },
    promptCapabilities: { embeddedContext: true, image: true },
    mcpCapabilities: { http: true },
  },
  authMethods: [
    {
      id: "sso",
      name: "Log in with SSO",
      description: "Opens your browser to authenticate with IBM SSO",
    },
  ],
  agentInfo: { name: "bob-shell", title: "Bob", version: "2.1.0" },
};
const BOB_MODES = {
  currentModeId: "agent",
  availableModes: [
    { id: "agent", name: "Agent", description: "Take your idea, or plan, and bring it to life" },
    {
      id: "plan",
      name: "Plan",
      description:
        "Plans tasks: analyzes requirements, researches and designs implementation steps",
    },
    { id: "ask", name: "Ask", description: "Ask questions and get explanations" },
  ],
};
const BOB_PERMISSION_OPTIONS = [
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

const update = (sessionUpdate: Record<string, unknown>) =>
  AcpScript.update(SESSION_ID, sessionUpdate);
/** A request Bob makes of T3, and the reply T3 must send. */
const bobAsks = (method: string, params: Record<string, unknown>): ProviderReplayEntry => ({
  type: "emit_inbound",
  label: method,
  frame: { kind: "request", method, params: { sessionId: SESSION_ID, ...params } },
});
const t3Replies = (method: string, result: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  label: `${method}.result`,
  frame: { kind: "response", method, result },
});

const openSession = [
  AcpScript.outbound("initialize"),
  AcpScript.answer("initialize", BOB_INITIALIZE),
  AcpScript.outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
  AcpScript.answer("session/new", { sessionId: SESSION_ID, modes: BOB_MODES, configOptions: [] }),
];
const prompt = AcpScript.outbound("session/prompt", { sessionId: SESSION_ID, prompt: "<any>" });
const endTurn = AcpScript.answer("session/prompt", { stopReason: "end_turn" });
// Bob advertises `sessionCapabilities.close`, so T3 closes the session on teardown.
const closeSession = [
  AcpScript.outbound("session/close", { sessionId: SESSION_ID }),
  AcpScript.answer("session/close", {}),
];

/**
 * Opens a Bob session against a scripted ACP agent, which fails on any frame
 * the script does not expect. Every scripted frame must be used.
 */
const runBobScript = Effect.fn("runBobScript")(function* (input: {
  readonly scenario: string;
  readonly frames: ReadonlyArray<ProviderReplayEntry>;
  readonly runtimeMode?: RuntimeMode;
  /** The thread's Mode pick. */
  readonly mode?: string;
  readonly drive: (
    harness: AdapterHarness.AdapterHarness,
  ) => Effect.Effect<void, ProviderAdapterError | AdapterHarness.AdapterHarnessWaitError>;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: `t3-bob-${input.scenario}-`,
  });
  const statusPath = path.join(replayDir, "status.json");
  const transcript = yield* decodeAcpReplayTranscript(
    AcpScript.transcript({
      provider: BOB_DRIVER_KIND,
      scenario: input.scenario,
      entries: input.frames,
    }),
    BOB_DRIVER_KIND,
  );
  const instanceId = ProviderInstanceId.make(`bob-${input.scenario}`);
  const adapter = yield* makeBobAdapter({
    instanceId,
    settings: ENABLED_BOB_SETTINGS,
    environment: {},
    selfInvocation: yield* resolveSelfInvocation(),
    makeRuntime: makeAcpReplayRuntime({
      transcript,
      statusPath,
      scriptPath: yield* path.fromFileUrl(
        new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
      ),
      childProcessSpawner,
      fileSystem,
    }),
  });
  yield* Effect.gen(function* () {
    const harness = yield* AdapterHarness.open(adapter, {
      threadId: ThreadId.make(`thread-bob-${input.scenario}`),
      cwd: replayDir,
      runtimeMode: input.runtimeMode ?? "approval-required",
      modelSelection: {
        instanceId,
        model: "default",
        ...(input.mode === undefined
          ? {}
          : { options: [{ id: "_t3/session-mode", value: input.mode }] }),
      },
    });
    yield* input.drive(harness);
    yield* harness.assertCanonicalInvariants();
  }).pipe(Effect.scoped);
  yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
});

const budgetExceeded = acpRequestError({
  code: -32603,
  message: "Internal error",
  data: {
    details: `BudgetExceededError: ${JSON.stringify({
      title: "Budget exceeded",
      description: "Your team has used its Bobcoins for this period.",
    })}`,
  },
});

const bobContractDriver = (overrides?: Parameters<typeof makeFakeAcpRuntime>[0]) =>
  makeAcpContractDriver({
    driver: BOB_DRIVER_KIND,
    defaultModel: "default",
    runtimeDefaults: {
      initializeResult: BOB_INITIALIZE as unknown as EffectAcpSchema.InitializeResponse,
      modes: BOB_MODES,
      configOptions: [],
      ...overrides,
    },
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        return yield* makeBobAdapter({
          instanceId: ProviderInstanceId.make("bob-contract"),
          settings: ENABLED_BOB_SETTINGS,
          environment: {},
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) => Effect.succeed(attach(input)),
        });
      }),
  });

AdapterContract.suite("BobAdapter", {
  ...bobContractDriver(),
  // Bob fails a prompt as -32603 "Internal error" and names the cause in `data.details`.
  usageLimitFailure: bobContractDriver({ onPrompt: () => Effect.fail(budgetExceeded) }).basicTurn,
});

describe("BobAdapter", () => {
  it.effect("launches with --auto-approve only for an unrestricted Full access thread", () =>
    Effect.forEach(
      [
        { policy: { runtimeMode: "full-access" }, args: ["acp", "--auto-approve"] },
        { policy: { runtimeMode: "approval-required" }, args: ["acp"] },
        { policy: { runtimeMode: "full-access", approvalPolicy: "on-request" }, args: ["acp"] },
      ] as const,
      ({ policy, args }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bob-launch-" });
          const fake = yield* makeFakeAcpRuntime({ modes: BOB_MODES, configOptions: [] });
          const launches: Array<ProviderAdapterRuntimePolicy> = [];
          const adapter = yield* makeBobAdapter({
            instanceId: ProviderInstanceId.make("bob-launch"),
            settings: ENABLED_BOB_SETTINGS,
            environment: {},
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: (runtimeInput) => {
              launches.push(runtimeInput.runtimePolicy);
              return Effect.succeed(fake.attach(runtimeInput));
            },
          });
          yield* AdapterHarness.open(adapter, { cwd, runtimePolicy: policy });
          assert.deepEqual(
            launches.map((launched) => bobAcpArgs(bobAutoApproves(launched))),
            [args],
          );
        }).pipe(Effect.scoped),
      { discard: true },
    ).pipe(Effect.provide(testLayer)),
  );

  it.effect("applies the thread's Mode with session/set_mode", () =>
    runBobScript({
      scenario: "mode",
      mode: "plan",
      frames: [
        ...openSession,
        AcpScript.outbound("session/set_mode", { sessionId: SESSION_ID, modeId: "plan" }),
        AcpScript.answer("session/set_mode", {}),
        prompt,
        endTurn,
        ...closeSession,
      ],
      drive: (harness) =>
        Effect.gen(function* () {
          const thread = yield* harness.ensureThread();
          const { terminal } = yield* thread.turn("Plan it");
          assert.equal(terminal.status, "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("BobAdapter approvals", () => {
  const command = "for i in 1 2 3; do echo line-$i; sleep 1; done";
  const toolCallId = "tooluse_ZeYSM488EYPyRIkrFyowPa";
  const commandCall = { toolCallId, title: command, kind: "execute", status: "pending" };
  const rawInput = { command, timeout_seconds: 10 };
  const text = (value: string) => [{ type: "content", content: { type: "text", text: value } }];
  const commandItems = (harness: AdapterHarness.AdapterHarness) =>
    harness
      .eventsOf("turn_item.updated")
      .flatMap((event) => (event.turnItem.type === "command_execution" ? [event.turnItem] : []));
  const offeredDecisions = (harness: AdapterHarness.AdapterHarness) =>
    harness
      .turnItems()
      .flatMap((item) =>
        item.type === "approval_request" ? [item.options?.map((option) => option.decision)] : [],
      );

  it.effect("shows all of a running command's output, which Bob sends a chunk at a time", () =>
    runBobScript({
      scenario: "command-output",
      frames: [
        ...openSession,
        prompt,
        update({ sessionUpdate: "tool_call", ...commandCall, rawInput, locations: [] }),
        bobAsks("session/request_permission", {
          options: BOB_PERMISSION_OPTIONS,
          toolCall: { ...commandCall, rawInput },
        }),
        t3Replies("session/request_permission", {
          outcome: { outcome: "selected", optionId: "allow" },
        }),
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" }),
        // Each update carries only the new chunk.
        ...["line-1\n", "line-2\n", "line-3\n"].map((chunk) =>
          update({ sessionUpdate: "tool_call_update", toolCallId, content: text(chunk) }),
        ),
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          rawOutput: { result: "line-1\nline-2\nline-3" },
          content: text("line-1\nline-2\nline-3"),
          status: "completed",
        }),
        endTurn,
        ...closeSession,
      ],
      drive: (harness) =>
        Effect.gen(function* () {
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Count to three");
          const approval = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: approval.id, decision: "accept" });
          yield* turn.awaitTerminal();
          assert.deepEqual(offeredDecisions(harness), [
            ["accept", "acceptForSession", "decline", "cancel"],
          ]);
          assert.deepEqual(
            commandItems(harness).flatMap((item) =>
              item.output === undefined ? [] : [[item.status, item.output]],
            ),
            [
              ["running", "line-1\n"],
              ["running", "line-1\nline-2\n"],
              ["running", "line-1\nline-2\nline-3\n"],
              ["completed", "line-1\nline-2\nline-3"],
            ],
          );
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("asks the user about what Bob holds back under --auto-approve", () =>
    runBobScript({
      scenario: "full-access-approval",
      runtimeMode: "full-access",
      frames: [
        ...openSession,
        prompt,
        update({ sessionUpdate: "tool_call", ...commandCall, rawInput, locations: [] }),
        // Not recorded: the Supervised request above, without the `allow_always`
        // Bob leaves out for a protected operation.
        bobAsks("session/request_permission", {
          options: BOB_PERMISSION_OPTIONS.filter((option) => option.kind !== "allow_always"),
          toolCall: { ...commandCall, rawInput },
        }),
        t3Replies("session/request_permission", {
          outcome: { outcome: "selected", optionId: "reject" },
        }),
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" }),
        endTurn,
        ...closeSession,
      ],
      drive: (harness) =>
        Effect.gen(function* () {
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Count to three");
          // Full access must not answer for the user here.
          const approval = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: approval.id, decision: "decline" });
          yield* turn.awaitTerminal();
          assert.deepEqual(offeredDecisions(harness), [["accept", "decline", "cancel"]]);
        }),
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("BobAdapter forms", () => {
  const questions = (harness: AdapterHarness.AdapterHarness) =>
    harness
      .turnItems()
      .flatMap((item) => (item.type === "user_input_request" ? item.questions : []));

  it.effect("answers Bob's license form with the boolean it requires", () =>
    runBobScript({
      scenario: "license",
      frames: [
        ...openSession,
        prompt,
        // Bob's license schema; the message is not recorded.
        bobAsks("elicitation/create", {
          mode: "form",
          message: "Accept the IBM license agreement to continue.",
          requestedSchema: {
            type: "object",
            properties: {
              accept: { type: "boolean", title: "I accept the IBM license agreement" },
            },
            required: ["accept"],
          },
        }),
        // Any other reply makes Bob fail the prompt with -32600.
        t3Replies("elicitation/create", { action: "accept", content: { accept: true } }),
        endTurn,
        ...closeSession,
      ],
      drive: (harness) =>
        Effect.gen(function* () {
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Say hello");
          const request = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: request.id, answers: { accept: "true" } });
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
          assert.deepEqual(
            questions(harness).map((question) => question.options.map((option) => option.label)),
            [["Accept", "Decline"]],
          );
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("asks Bob's follow-up as one question and sends typed text as `other`", () => {
    const toolCallId = "tooluse_8ASM2hMIM5kxvAQCHp8ghH";
    const result = "Agent asked: Which color do you prefer?\n\nUser replied: green";
    return runBobScript({
      scenario: "follow-up",
      frames: [
        ...openSession,
        prompt,
        update({
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Asking follow up",
          kind: "other",
          rawInput: {
            question: "Which color do you prefer?",
            suggestion_a: "Red",
            suggestion_b: "Green",
            suggestion_c: "Blue",
          },
          locations: [],
          status: "pending",
        }),
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" }),
        bobAsks("elicitation/create", {
          mode: "form",
          message: "Which color do you prefer?",
          requestedSchema: {
            type: "object",
            properties: {
              answer: {
                type: "string",
                title: "Answer",
                oneOf: [
                  { const: "Red", title: "Red" },
                  { const: "Green", title: "Green" },
                  { const: "Blue", title: "Blue" },
                ],
              },
              other: { type: "string", title: "Or type your own answer" },
            },
          },
        }),
        t3Replies("elicitation/create", { action: "accept", content: { other: "green" } }),
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          rawOutput: { result },
          content: [{ type: "content", content: { type: "text", text: result } }],
          status: "completed",
        }),
        endTurn,
        ...closeSession,
      ],
      drive: (harness) =>
        Effect.gen(function* () {
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Ask me a color");
          const request = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: request.id, answers: { answer: "green" } });
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
          assert.deepEqual(
            questions(harness).map((question) => [
              question.id,
              question.question,
              question.options.map((option) => option.label),
            ]),
            [["answer", "Which color do you prefer?", ["Red", "Green", "Blue"]]],
          );
        }),
    }).pipe(Effect.provide(testLayer));
  });
});

describe("BobAdapter subagents", () => {
  it.effect("shows Bob's one-call subagent as a child thread with its task and reply", () => {
    const toolCallId = "tooluse_R8YhBscqnP4eJaJyUiLkig";
    const task =
      "List the file names (not directories, just file names) in the workspace root at <workspace> and report them.";
    const call = {
      toolCallId,
      title: `Running subagent: ${task}`,
      kind: "other",
      rawInput: { name: "explore", description: task },
      status: "pending",
    };
    const result =
      "<task_result>\n**File names in workspace root:**\n- README.md\n- hello.txt\n</task_result>";
    return runBobScript({
      scenario: "subagent",
      frames: [
        ...openSession,
        prompt,
        update({ sessionUpdate: "tool_call", ...call, locations: [] }),
        bobAsks("session/request_permission", { options: BOB_PERMISSION_OPTIONS, toolCall: call }),
        t3Replies("session/request_permission", {
          outcome: { outcome: "selected", optionId: "allow" },
        }),
        update({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" }),
        // Bob sends none of the subagent's own frames, only its result.
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          rawOutput: { result },
          content: [{ type: "content", content: { type: "text", text: result } }],
          status: "completed",
        }),
        endTurn,
        ...closeSession,
      ],
      drive: (harness) =>
        Effect.gen(function* () {
          const thread = yield* harness.ensureThread();
          const turn = yield* thread.startTurn("Explore the workspace");
          const approval = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: approval.id, decision: "accept" });
          yield* turn.awaitTerminal();

          const [subagent, ...others] = harness.subagents();
          assert.lengthOf(others, 0);
          assert.equal(subagent?.status, "completed");
          assert.equal(subagent?.title, "explore");
          assert.equal(subagent?.nativeTaskRef?.nativeId, toolCallId);
          assert.equal(
            subagent?.result,
            "**File names in workspace root:**\n- README.md\n- hello.txt",
          );
          const childThreadId = subagent?.childThreadId;
          assert.deepEqual(
            harness
              .eventsOf("app_thread.created")
              .map((event) => [
                event.appThread.id,
                event.appThread.lineage.parentThreadId,
                event.appThread.lineage.relationshipToParent,
              ]),
            [[childThreadId, thread.threadId, "subagent"]],
          );
          // The child thread holds the task as its prompt and the result as its reply.
          assert.deepEqual(
            harness
              .eventsOf("message.updated")
              .flatMap((event) =>
                event.message.threadId === childThreadId
                  ? [[event.message.role, event.message.text]]
                  : [],
              ),
            [
              ["user", subagent?.prompt],
              ["assistant", subagent?.result],
            ],
          );
        }),
    }).pipe(Effect.provide(testLayer));
  });
});
