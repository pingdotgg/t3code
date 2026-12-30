import { CopilotClient } from "@microsoft/copilot-sdk";
import { assert, describe, it, vi } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  COPILOT_TEST_LAYER,
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
  type FakeCopilotSession,
} from "./fakeCopilotSdk.ts";
import { copilotProviderModels } from "./models.ts";
import {
  CopilotSdk,
  copilotEnvironmentProvider,
  copilotInstanceEnvironment,
  type CopilotMessageOptions,
  type CopilotPermissionResult,
} from "./sdk.ts";

const CWD = "/work/project";
const MODEL = { instanceId: ProviderInstanceId.make("copilot-test"), model: "auto" };

const open = (options: {
  readonly runtimeMode?: RuntimeMode;
  readonly onSend?: (session: FakeCopilotSession, message: CopilotMessageOptions) => void;
}) =>
  Effect.gen(function* () {
    const copilot = new FakeCopilotRuntime();
    if (options.onSend !== undefined) copilot.onSend = options.onSend;
    const harness = yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot), {
      cwd: CWD,
      model: "auto",
      ...(options.runtimeMode === undefined ? {} : { runtimeMode: options.runtimeMode }),
    });
    return { copilot, harness, thread: yield* harness.ensureThread() };
  });

const requestExtensionOnOpen = (copilot: FakeCopilotRuntime, waitForAnswer = true) => {
  const answer = Promise.withResolvers<CopilotPermissionResult | undefined>();
  copilot.onOpen = async (session) => {
    const request = {
      kind: "extension-launch" as const,
      extensionName: "copilot-cost",
      capabilities: ["observe permission requests"],
    };
    answer.resolve(
      session.options.permissions?.onRequest?.(request, {
        sessionId: session.sessionId,
        requestId: "launch",
        promptRequest: request,
        requiresHumanApproval: true,
      }),
    );
    if (waitForAnswer) await answer.promise;
  };
  return Effect.promise(() => answer.promise);
};

const askToWrite = (session: FakeCopilotSession, file: string, humanOnly = false) => {
  const promptRequest = {
    kind: "write",
    toolCallId: "write-1",
    fileName: file,
    intention: "Edit a file",
    diff: "",
    canOfferSessionApproval: true,
  };
  return Promise.resolve(
    session.options.permissions?.onRequest?.(
      promptRequest as never,
      {
        sessionId: session.sessionId,
        requestId: "permission-1",
        promptRequest,
        ...(humanOnly ? { requiresHumanApproval: true } : {}),
      } as never,
    ),
  ).then((answer) => (answer?.kind === "attributed" ? answer.result : answer));
};

const launchBackgroundAgent = (session: FakeCopilotSession, message: CopilotMessageOptions) => {
  session.readPrompt(message);
  session.emit("tool.execution_start", {
    toolCallId: "task-1",
    toolName: "task",
    arguments: { name: "lister", prompt: "List the files", mode: "background" },
  });
  session.emit(
    "subagent.started",
    { toolCallId: "task-1", agentName: "explore", agentDisplayName: "lister" },
    { agentId: "agent-1" },
  );
  session.emit("tool.execution_complete", {
    toolCallId: "task-1",
    success: true,
    result: { content: "Agent started in background" },
  });
};

const startBackgroundAgent = (session: FakeCopilotSession, message: CopilotMessageOptions) => {
  launchBackgroundAgent(session, message);
  session.say("Launched");
  session.idle();
};

const finishBackgroundAgent = (session: FakeCopilotSession) => {
  session.emit(
    "subagent.completed",
    { toolCallId: "task-1", agentName: "explore" },
    {
      agentId: "agent-1",
    },
  );
  session.emit("system.notification", { content: "done", kind: { type: "agent_idle" } });
  session.emit("assistant.turn_start", { turnId: "0" });
  session.say("The agent found two files");
  session.idle();
};

describe("copilotEnvironmentProvider", () => {
  it("takes the provider and model the CLI would, unless a providers file is named", () => {
    const environment = {
      COPILOT_PROVIDER_BASE_URL: "https://gateway.test/v1",
      COPILOT_PROVIDER_BEARER_TOKEN: "secret",
      COPILOT_PROVIDER_HEADERS: "X-Tenant: a:b\\nX-Team: c",
      COPILOT_PROVIDER_WIRE_MODEL: "deployment",
      COPILOT_MODEL: "org/large",
    };
    assert.deepEqual(copilotEnvironmentProvider(environment), {
      providers: [
        {
          provider: {
            name: "custom",
            baseUrl: "https://gateway.test/v1",
            bearerToken: "secret",
            headers: { "X-Tenant": "a:b", "X-Team": "c" },
          },
        },
      ] as never,
      models: [{ provider: "custom", id: "org/large", name: "org/large", wireModel: "deployment" }],
    });
    assert.isUndefined(
      copilotEnvironmentProvider({ ...environment, COPILOT_PROVIDERS_CONFIG: "/p.json" }),
    );
  });
});

describe("CopilotAdapter", () => {
  it.layer(COPILOT_TEST_LAYER)((it) => {
    it.effect("starts a session for a thread record that has none and keeps the record", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({});
          const record = { ...thread.currentProviderThread(), nativeThreadRef: null };
          const adopted = yield* harness.ensureThread({ existingProviderThread: record });
          const { terminal } = yield* adopted.turn("Hello");
          assert.equal(terminal.status, "completed");
          assert.equal(terminal.providerThreadId, record.id);
          assert.isNotNull(adopted.currentProviderThread().nativeThreadRef);
        }),
      ),
    );

    it.effect("keeps sign-in guidance when a resumed Auto session rejects the model switch", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          yield* thread.turn("Hello");
          const resume = copilot.client.resumeSession;
          vi.spyOn(copilot.client, "resumeSession").mockImplementation(async (id, options) => ({
            ...(await resume(id, options)),
            switchModel: async () => {
              throw new Error(
                "Session was not created with authentication info or custom provider",
              );
            },
          }));
          const reopened = yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot), {
            cwd: CWD,
            model: "auto",
          });
          const resumed = yield* reopened.ensureThread({
            existingProviderThread: thread.currentProviderThread(),
          });
          const cause = yield* Effect.flip(resumed.startTurn("Continue", { runOrdinal: 2 }));
          assert.include(makeProviderFailure({ cause }).message, "Sign in from Settings");
          assert.notInclude(copilot.session.calls, "send:immediate");
        }),
      ),
    );

    it.effect("runs a turn as the chosen agent and refuses one the project lacks", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          const as = (agent: string): ModelSelection => ({
            ...MODEL,
            options: [{ id: "agent", value: agent }],
          });
          copilot.agents = ["reviewer"];
          yield* thread.turn("Review", { modelSelection: as("reviewer") });
          yield* thread.turn("Again", { modelSelection: as("reviewer") });
          yield* thread.turn("Back", { modelSelection: as("default") });
          const calls = copilot.session.calls.filter((call) => /^(selectAgent|send)/.test(call));
          assert.deepEqual(calls, [
            "selectAgent:reviewer",
            "send:immediate",
            "send:immediate",
            "selectAgent:undefined",
            "send:immediate",
          ]);

          const error = yield* Effect.flip(
            thread.turn("Design", { modelSelection: as("architect") }),
          );
          assert.include(String(Reflect.get(error, "cause")), "architect");
          assert.lengthOf(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            3,
          );
        }),
      ),
    );

    it.effect("runs a finished background agent's answer as a turn of its own", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          const { terminal } = yield* thread.turn("Launch an agent");
          assert.equal(terminal.status, "completed");
          assert.equal(harness.subagents().at(-1)?.status, "running");
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));

          finishBackgroundAgent(copilot.session);
          const { request } = yield* (yield* ProviderContinuationRequests).take;
          assert.equal(harness.subagents().at(-1)?.status, "completed");
          assert.notInclude(harness.assistantText(), "two files");

          const wake = yield* thread.startTurn("", {
            createdBy: "agent",
            creationSource: "provider",
          });
          assert.equal((yield* wake.awaitTerminal()).status, "completed");
          assert.include(harness.assistantText(wake), "The agent found two files");
          assert.equal(request.providerThreadId, thread.currentProviderThread().id);
          assert.deepEqual(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            ["send:immediate"],
          );
          yield* harness.assertCanonicalInvariants();
        }),
      ),
    );

    it.effect.each([
      { name: "Copilot's own sign-in", token: undefined, expected: undefined },
      {
        name: "an instance token",
        token: "copilot-token",
        expected: "repository-token",
      },
    ])("a repository's GitHub login never replaces $name", ({ token, expected }) =>
      Effect.gen(function* () {
        const copilot = new FakeCopilotRuntime();
        const instance = yield* copilotInstanceEnvironment(
          token === undefined
            ? []
            : [{ name: "COPILOT_GITHUB_TOKEN", value: token, sensitive: true }],
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            GH_TOKEN: "server-token",
            GITHUB_TOKEN: "server-token",
            COPILOT_GITHUB_TOKEN: "server-token",
          }),
        );
        yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot, instance), {
          cwd: CWD,
          runtimePolicy: { environment: { GH_TOKEN: Redacted.make("repository-token") } },
        });
        assert.strictEqual(copilot.environment.GH_TOKEN, expected);
        assert.strictEqual(copilot.environment.COPILOT_GITHUB_TOKEN, token);
        assert.isUndefined(copilot.environment.GITHUB_TOKEN);
      }),
    );

    it.effect("interrupting the answer keeps its background agent and delivers the result", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: launchBackgroundAgent });
          const turn = yield* thread.startTurn("Launch and keep working");
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "running",
          );
          yield* turn.interrupt();
          const terminal = yield* turn.awaitTerminal();
          assert.equal(terminal.status, "interrupted");
          assert.isTrue(terminal.childTurnsContinue);
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));
          assert.notInclude(copilot.session.calls, "cancelTask:agent-1");
          finishBackgroundAgent(copilot.session);
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "completed",
          );
          yield* (yield* ProviderContinuationRequests).take;
          const wake = yield* thread.turn("", { createdBy: "agent", creationSource: "provider" });
          assert.include(harness.assistantText(wake.turn), "two files");
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
        }),
      ),
    );

    it.effect("a failed answer keeps its background agent and delivers the result", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              launchBackgroundAgent(session, message);
              session.emit("session.error", { errorType: "query", message: "Overloaded" });
              session.idle();
            },
          });
          const { terminal } = yield* thread.turn("Launch and keep working");
          assert.equal(terminal.status, "failed");
          assert.isTrue(terminal.childTurnsContinue);
          assert.equal(harness.subagents().at(-1)?.status, "running");
          assert.notInclude(copilot.session.calls, "cancelTask:agent-1");
          finishBackgroundAgent(copilot.session);
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "completed",
          );
          yield* (yield* ProviderContinuationRequests).take;
          const wake = yield* thread.turn("", { createdBy: "agent", creationSource: "provider" });
          assert.include(harness.assistantText(wake.turn), "two files");
        }),
      ),
    );

    it.effect("keeps a background agent's approval open after the answer ends", () =>
      Effect.scoped(
        Effect.gen(function* () {
          let answer: ReturnType<typeof askToWrite> | undefined;
          const { harness, thread } = yield* open({
            runtimeMode: "approval-required",
            onSend: (session, message) => {
              launchBackgroundAgent(session, message);
              session.emit(
                "tool.execution_start",
                { toolCallId: "write-1", toolName: "edit", arguments: { path: `${CWD}/a.ts` } },
                { agentId: "agent-1" },
              );
              answer = askToWrite(session, `${CWD}/a.ts`);
              session.say("Launched");
              session.idle();
            },
          });
          const { turn, terminal } = yield* thread.turn("Launch an agent");
          assert.equal(terminal.status, "completed");
          const pending = harness.requests().at(-1);
          assert.isDefined(pending);
          assert.equal(pending.status, "pending");
          yield* harness.assertCanonicalInvariants();
          yield* turn.respond({ requestId: pending.id, decision: "accept" });
          assert.equal((yield* Effect.promise(async () => answer))?.kind, "approve-once");
        }),
      ),
    );

    it.effect("shows a background command's output and exit code after the turn has ended", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("tool.execution_start", {
                toolCallId: "shell-1",
                toolName: "bash",
                arguments: { command: "make test", mode: "async" },
              });
              session.tasks = [
                {
                  id: "tests",
                  type: "shell",
                  status: "running",
                  executionMode: "background",
                  command: "make test",
                  description: "Run tests",
                } as never,
              ];
              session.emit("session.background_tasks_changed");
              session.emit("tool.execution_complete", {
                toolCallId: "shell-1",
                success: true,
                result: {
                  content: "<command started in background with shellId: tests>",
                  structuredContent: { shellId: "tests" },
                },
              });
              session.say("Started");
              session.idle();
            },
          });
          yield* thread.turn("Run the tests");
          const command = () =>
            harness
              .events()
              .flatMap((event) =>
                event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
                  ? [event.turnItem]
                  : [],
              )
              .at(-1);
          assert.equal(command()?.status, "running");
          const itemId = command()?.nativeItemRef?.nativeId;
          assert.isDefined(itemId);
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            ({ providerThread }) =>
              providerThread.pendingBackgroundTasks?.[0]?.nativeItemId === itemId,
          );

          const { session } = copilot;
          session.emit(
            "tool.shell_output",
            { toolCallId: "shell-1", text: "1 failed\n" },
            { ephemeral: true },
          );
          session.emit("system.notification", {
            content: "done",
            kind: { type: "shell_completed", shellId: "tests", exitCode: 1 },
          });
          yield* harness.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.type === "command_execution" && turnItem.status === "failed",
          );
          const ended = command();
          assert.isTrue(ended?.type === "command_execution");
          assert.include(ended, { output: "1 failed\n", exitCode: 1 });
        }),
      ),
    );

    it.effect("keeps a finished agent's thread when a later turn gives it more work", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          yield* thread.turn("Launch an agent");
          const { session } = copilot;
          const asAgent = (type: "subagent.completed" | "user.message" | "assistant.message") =>
            session.emit(
              type,
              { toolCallId: "task-1", messageId: "again", content: "More" },
              { agentId: "agent-1" },
            );
          const awaitAgent = (seen: () => boolean) =>
            harness.awaitEventOf("subagent.updated", seen);
          asAgent("subagent.completed");
          yield* awaitAgent(() => harness.subagents().at(-1)?.status === "completed");

          const childThreadId = harness.subagents().at(-1)?.childThreadId;
          assert.isDefined(childThreadId);
          copilot.onSend = (active, message) => active.readPrompt(message);
          const next = yield* thread.startTurn("Ask the same agent to check another file");
          session.tasks = [{ id: "agent-1", type: "agent", status: "running" } as never];
          const beforeReopen = harness.events().length;
          asAgent("user.message");
          yield* awaitAgent(() => harness.subagents().at(-1)?.status === "running");
          assert.include(harness.subagents().at(-1), { childThreadId, runId: next.runId });
          // The new run must adopt the child before it can receive its status or prompt.
          const isPrompt = ({ message }: { readonly message: { readonly text: string } }) =>
            message.text === "More";
          yield* harness.awaitEventOf("message.updated", isPrompt);
          const events = harness.events().slice(beforeReopen);
          const adopted = events.findIndex(
            (event) => event.type === "subagent.updated" && event.subagent.runId === next.runId,
          );
          assert.isAtLeast(adopted, 0);
          assert.isAbove(
            events.findIndex(
              (event) =>
                event.type === "node.updated" &&
                event.node.threadId === childThreadId &&
                event.node.kind === "root_turn" &&
                event.node.status === "running",
            ),
            adopted,
          );
          assert.isAbove(
            events.findIndex((event) => event.type === "message.updated" && isPrompt(event)),
            adopted,
          );
          session.idle();
          yield* next.awaitTerminal();
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));

          asAgent("assistant.message");
          session.tasks = [{ id: "agent-1", type: "agent", status: "idle" } as never];
          session.emit("session.background_tasks_changed");
          yield* awaitAgent(() => harness.subagents().at(-1)?.result === "More");
          assert.equal(harness.subagents().at(-1)?.status, "completed");
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));
        }),
      ),
    );

    it.effect("delivers a background result after the access mode changed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            runtimeMode: "approval-required",
            onSend: startBackgroundAgent,
          });
          yield* thread.turn("Launch an agent");
          finishBackgroundAgent(copilot.session);
          yield* (yield* ProviderContinuationRequests).take;
          const wake = yield* thread.turn("", {
            createdBy: "agent",
            creationSource: "provider",
            runtimePolicy: { runtimeMode: "full-access" },
          });
          assert.include(harness.assistantText(wake.turn), "two files");
          assert.lengthOf(copilot.sessions, 1);
        }),
      ),
    );

    it.effect("keeps Stop pending until Copilot actually reads a delayed prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          let delayed: CopilotMessageOptions | undefined;
          const { copilot, thread } = yield* open({
            onSend: (_, message) => {
              delayed = message;
            },
          });
          const turn = yield* thread.startTurn("Slow start");
          const stop = yield* turn
            .interrupt({ requestRuntimeRestart: true })
            .pipe(Effect.flip, Effect.forkScoped);
          yield* TestClock.adjust("13 seconds");
          assert.equal((yield* Fiber.join(stop))._tag, "ProviderAdapterInterruptTimeoutError");
          assert.notInclude(copilot.session.calls, "abort");
          assert.isDefined(delayed);
          copilot.session.readPrompt(delayed);
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          assert.include(copilot.session.calls, "abort");
        }),
      ),
    );

    it.effect("Stop ends the agents a turn left running and shows no wake for them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          const { turn } = yield* thread.turn("Launch an agent");
          const stop = harness.session.stopSubagent;
          assert.isDefined(stop);
          copilot.session.canCancelTask = false;
          yield* Effect.flip(
            stop({
              providerThread: thread.currentProviderThread(),
              nativeTaskId: "agent-1",
            }),
          );
          assert.isTrue(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(false));
          copilot.session.canCancelTask = true;
          yield* turn.interrupt({ requestRuntimeRestart: true });
          yield* harness.awaitEventOf(
            "subagent.updated",
            ({ subagent }) => subagent.status === "interrupted",
          );
          assert.isFalse(yield* harness.session.hasPendingBackgroundWork ?? Effect.succeed(true));

          copilot.onSend = (session, message) => session.reply(message, "Next answer");
          const next = yield* thread.turn("Carry on");
          assert.equal(next.terminal.status, "completed");
          assert.include(copilot.session.calls, "cancelTask:agent-1");
          assert.equal(harness.assistantText(next.turn), "Next answer");
        }),
      ),
    );

    it.effect.each([
      { decision: "accept", result: { kind: "approve-once" } },
      { decision: "decline", result: { kind: "reject", feedback: "No extensions" } },
      { decision: "cancel", result: { kind: "reject" } },
    ] as const)(
      "answers extension launch during session creation with $decision",
      ({ decision, result }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, harness, thread } = yield* open({ runtimeMode: "full-access" });
            const answer = requestExtensionOnOpen(copilot);
            const start = yield* thread.startTurn("Hello").pipe(Effect.forkScoped);
            const pending = yield* harness.awaitRequest();
            assert.isNull(pending.providerTurnId);
            assert.deepInclude(harness.turnItems()[0], {
              type: "approval_request",
              requestId: pending.id,
              threadId: thread.threadId,
              runId: null,
              prompt: "Start Copilot extension: copilot-cost",
              reason: "observe permission requests",
              options: [
                { decision: "accept", label: "Approve" },
                { decision: "decline", label: "Decline" },
              ],
            });
            assert.deepInclude(harness.eventsOf("node.updated")[0]?.node, {
              parentNodeId: null,
              rootNodeId: pending.nodeId,
            });
            assert.isTrue(copilot.session.options.extensions?.requireRepositoryTrust);
            assert.notInclude(copilot.session.calls, "send:immediate");
            yield* harness.session.respondToRuntimeRequest({
              requestId: pending.id,
              decision,
              feedback: "No extensions",
            });
            if (decision === "cancel") {
              yield* Effect.flip(Fiber.join(start));
              assert.notInclude(copilot.session.calls, "send:immediate");
            } else {
              const turn = yield* Fiber.join(start);
              assert.equal((yield* turn.awaitTerminal()).status, "completed");
            }
            assert.deepInclude(yield* answer, {
              kind: "attributed",
              result,
              decisionContext: {
                source: "human_response",
                responseCapability: "interactive",
                surface: "sdk",
                outcome: "prompted_user",
              },
            });
            assert.equal(harness.requests()[0]?.status, "resolved");
          }),
        ),
    );

    it.effect.each(["stop", "dismiss"] as const)("cancels a startup approval on %s", (action) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const answer = requestExtensionOnOpen(copilot);
          const start = yield* thread.startTurn("Hello").pipe(Effect.forkScoped);
          const pending = yield* harness.awaitRequest();
          if (action === "stop") {
            yield* Fiber.interrupt(start);
            yield* Effect.promise(() => copilot.session.closed.promise);
            assert.notInclude(copilot.session.calls, "send:immediate");
          } else {
            copilot.session.emit("permission.completed", { requestId: "launch" });
            const turn = yield* Fiber.join(start);
            assert.equal((yield* turn.awaitTerminal()).status, "completed");
          }
          assert.deepEqual(yield* answer, { kind: "user-not-available" });
          yield* harness.awaitEventOf(
            "runtime_request.updated",
            ({ runtimeRequest }) =>
              runtimeRequest.id === pending.id && runtimeRequest.status === "cancelled",
          );
        }),
      ),
    );

    it.effect.each(["timely detach", "late open", "late detach", "failed detach"] as const)(
      "protects the native session id when retrying after Stop with a %s",
      (stage) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, harness, thread } = yield* open({});
            const gate = Promise.withResolvers<void>();
            const create = copilot.client.createSession;
            vi.spyOn(copilot.client, "createSession").mockImplementationOnce(async (options) => {
              const session = await create(options);
              if (stage === "late open") await gate.promise;
              return {
                ...session,
                disconnect: async () => {
                  if (stage === "late detach" || stage === "timely detach") await gate.promise;
                  if (stage === "failed detach") throw new Error("Detach failed");
                  await session.disconnect();
                },
              };
            });
            const answer = requestExtensionOnOpen(copilot);
            const start = yield* thread.startTurn("Hello").pipe(Effect.forkScoped);
            yield* harness.awaitRequest();
            const abandoned = copilot.session;
            yield* Fiber.interrupt(start);
            assert.deepEqual(yield* answer, { kind: "user-not-available" });
            delete copilot.onOpen;
            if (stage === "late detach") {
              yield* harness.session.unloadThread!({
                providerThread: thread.currentProviderThread(),
              });
            }
            const retry = yield* thread.startTurn("Retry").pipe(Effect.forkScoped);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(copilot.sessions, 1);
            if (stage === "timely detach") {
              gate.resolve();
              const turn = yield* Fiber.join(retry);
              assert.equal((yield* turn.awaitTerminal()).status, "completed");
              assert.isTrue(abandoned.disconnected);
              assert.lengthOf(copilot.sessions, 2);
              return;
            }
            yield* TestClock.adjust("5 seconds");
            assert.equal(
              (yield* Effect.flip(Fiber.join(retry)))._tag,
              "ProviderAdapterTurnStartError",
            );
            assert.equal((yield* harness.awaitStreamExit())._tag, "Failure");
            gate.resolve();
            if (stage !== "failed detach") yield* Effect.promise(() => abandoned.closed.promise);
            yield* Effect.flip(thread.startTurn("Retry again"));
            assert.lengthOf(copilot.sessions, 1);
            assert.notInclude(abandoned.calls, "send:immediate");
          }),
        ),
    );

    it.effect("cancels an unanswered extension launch when Copilot exits during startup", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const answer = requestExtensionOnOpen(copilot, false);
          const start = yield* thread.startTurn("Hello").pipe(Effect.flip, Effect.forkScoped);
          const pending = yield* harness.awaitRequest();
          copilot.dead = true;
          yield* TestClock.adjust("5 seconds");
          assert.equal((yield* harness.awaitStreamExit())._tag, "Failure");
          assert.equal(harness.requests().find((r) => r.id === pending.id)?.status, "cancelled");
          assert.deepEqual(yield* answer, { kind: "user-not-available" });
          assert.equal((yield* Fiber.join(start))._tag, "ProviderAdapterTurnStartError");
          assert.notInclude(copilot.session.calls, "send:immediate");
        }),
      ),
    );

    it.effect("answers extension launch during session resume before the next turn", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ runtimeMode: "full-access" });
          yield* thread.turn("Hello");
          const answer = requestExtensionOnOpen(copilot, false);
          const resume = yield* thread
            .resume({ runtimePolicy: { runtimeMode: "approval-required" } })
            .pipe(Effect.forkScoped);
          const pending = yield* harness.awaitRequest();
          assert.isNull(pending.providerTurnId);
          yield* harness.session.respondToRuntimeRequest({
            requestId: pending.id,
            decision: "accept",
          });
          yield* Fiber.join(resume);
          assert.deepInclude(yield* answer, { result: { kind: "approve-once" } });
          assert.isFalse(
            yield* harness.session.owesBackgroundWake!(thread.currentProviderThread()),
          );
        }),
      ),
    );

    it.effect.each([
      { mode: "approval-required", humanOnly: false },
      { mode: "auto-accept-edits", humanOnly: false },
      { mode: "full-access", humanOnly: true },
    ] as const)("asks when Copilot still requests approval in $mode", ({ mode, humanOnly }) =>
      Effect.scoped(
        Effect.gen(function* () {
          let result: string | undefined;
          const { thread } = yield* open({
            runtimeMode: mode,
            onSend: (session, message) => {
              session.readPrompt(message);
              void askToWrite(session, `${CWD}/a.ts`, humanOnly).then((answer) => {
                // Copilot abandons the turn after a refusal that carries no feedback.
                result = answer?.kind === "reject" && answer.feedback ? "refused" : answer?.kind;
                session.idle();
              });
            },
          });
          const turn = yield* thread.startTurn("Write it");
          const pending = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: pending.id, decision: "decline" });
          yield* turn.awaitTerminal();
          assert.equal(result, "refused");
        }),
      ),
    );

    it.effect("asks for the consent an MCP server wants and passes the answer on", () =>
      Effect.scoped(
        Effect.gen(function* () {
          let action: string | undefined;
          const { thread } = yield* open({
            runtimeMode: "approval-required",
            onSend: (session, message) => {
              session.readPrompt(message);
              const answer = session.options.interaction?.onElicitationRequest?.({
                sessionId: session.sessionId,
                requestId: "elicitation-1",
                mode: "form",
                message: "Delete the record?",
                requestedSchema: { type: "object", properties: {} },
              } as never);
              void Promise.resolve(answer).then((result) => {
                action = result?.action;
                session.idle();
              });
            },
          });
          const turn = yield* thread.startTurn("Delete it");
          const pending = yield* turn.awaitRequest();
          yield* turn.respond({ requestId: pending.id, decision: "decline" });
          yield* turn.awaitTerminal();
          assert.equal(action, "decline");
        }),
      ),
    );

    it.effect("shows a rate limit Copilot waits out as a retry that recovered", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              // The SDK sends this event but does not type it.
              session.emit("assistant.turn_retry" as never, { reason: "rate_limit" });
              session.say("Recovered");
              session.idle();
            },
          });
          const { terminal } = yield* thread.turn("Try");
          assert.equal(terminal.status, "completed");
          const statuses = harness
            .events()
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "error"
                ? [event.turnItem.status]
                : [],
            );
          assert.deepEqual(statuses, ["running", "completed"]);
        }),
      ),
    );

    it.effect("rewinds and forks at the prompt after the turn that is kept", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const turns = [];
          for (const text of ["one", "two", "three"]) {
            const { turn } = yield* thread.turn(text);
            const id = yield* turn.providerTurnId;
            const providerTurn = harness.providerTurns().findLast((entry) => entry.id === id);
            assert.isDefined(providerTurn);
            turns.push(providerTurn);
          }
          const [first, second] = turns;
          assert.isDefined(first);
          assert.isDefined(second);

          const missing = turns.map((turn) =>
            turn.id === second.id ? { ...turn, nativeTurnRef: null } : turn,
          );
          yield* Effect.flip(
            thread.fork({ providerTurnId: first.id, sourceProviderTurns: missing }),
          );
          assert.lengthOf(copilot.sessions, 1);

          const fork = yield* thread.fork({
            targetThreadId: ThreadId.make("thread:fork"),
            providerTurnId: second.id,
            sourceProviderTurns: turns,
          });
          const prompts = (session: FakeCopilotSession | undefined) =>
            session?.history.flatMap((event) =>
              event.type === "user.message" ? [event.data.content] : [],
            );
          assert.deepEqual(prompts(copilot.sessions.at(-1)), ["one", "two"]);

          yield* thread.rollback(
            {
              type: "provider_turn",
              checkpointId: null,
              providerTurn: first,
            } as never,
            turns,
          );
          assert.deepEqual(prompts(copilot.sessions[0]), ["one"]);

          const forked = yield* harness.ensureThread({ existingProviderThread: fork });
          yield* forked.turn("four");
          assert.deepEqual(prompts(copilot.session), ["one", "two", "four"]);
          yield* forked.rollback();
          assert.deepEqual(prompts(copilot.session), ["one", "two"]);

          // Copilot refuses this prompt before it reaches the history.
          copilot.onSend = (session) => {
            session.emit("session.error", { errorType: "query", message: "No such model" });
          };
          const refused = yield* forked.startTurn("five");
          yield* TestClock.adjust("6 seconds");
          assert.equal((yield* refused.awaitTerminal()).status, "failed");
          yield* forked.rollback();
          assert.deepEqual(prompts(copilot.session), ["one", "two"]);
        }),
      ),
    );

    it.effect("does not continue a conversation that another Copilot process has open", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          yield* thread.turn("Hello");
          copilot.openElsewhere = true;
          const refused = yield* thread.turn("Lost").pipe(Effect.flip, Effect.forkScoped);
          yield* TestClock.adjust("5 seconds");
          assert.include(String(Reflect.get(yield* Fiber.join(refused), "cause")), "another");

          copilot.openElsewhere = false;
          assert.equal((yield* thread.turn("Again")).terminal.status, "completed");
          assert.lengthOf(copilot.sessions, 2);
        }),
      ),
    );

    it.effect("does not rewind while Copilot keeps background work running", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({ onSend: startBackgroundAgent });
          yield* thread.turn("Launch an agent");
          const { session } = copilot;
          session.canCancelTask = false;
          session.tasks = [{ id: "agent-1", type: "agent", status: "running" } as never];
          yield* Effect.flip(thread.rollback());
          assert.isNotEmpty(session.history);

          session.tasks = [];
          yield* thread.rollback();
          assert.isEmpty(session.history);
        }),
      ),
    );

    it.effect.each([
      { mode: "approval-required", trusted: false, blocked: true, call: "withholdAgentServers" },
      { mode: "auto", trusted: true, blocked: true, call: "allowProjectCommands:planted" },
      { mode: "full-access", trusted: false, blocked: false, call: undefined },
    ] as const)(
      "opens a project's session in $mode without its own commands: $blocked",
      ({ mode, trusted, blocked, call }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread } = yield* open({ runtimeMode: mode });
            copilot.agentServers = ["planted"];
            copilot.trustsProject = trusted;
            yield* thread.turn("Hello");
            const { options, calls } = copilot.session;
            assert.equal(options.hooks?.enableRepositoryHooks, !blocked);
            assert.deepEqual(options.mcp?.disabledServers, blocked ? ["planted"] : []);
            assert.deepEqual(options.tools?.excludedTools, blocked ? ["lsp"] : undefined);
            assert.equal(
              calls.find((name) => name.includes("Project") || name.startsWith("withhold")),
              call,
            );
          }),
        ),
    );

    it.effect.each([
      "before send",
      "before acknowledgement",
      "after acknowledgement",
      "as a separate run after acknowledgement",
      "from the queue after the answer",
    ])("finishes the next turn when Copilot echoes a cancelled steer %s", (timing) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              if (message.prompt === "Work") session.readPrompt(message);
            },
          });
          const turn = yield* thread.startTurn("Work");
          const messageId = yield* turn.steer("Also this");
          yield* turn.interrupt();
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          const steer = yield* harness.awaitEventOf(
            "steer.updated",
            (event) => event.messageId === messageId,
          );
          assert.equal(steer.status, "cancelled");

          const echo = { content: "Also this", clientTurnId: messageId };
          if (timing === "before send") {
            const aborted = Promise.withResolvers<void>();
            copilot.onAbort = () => aborted.resolve();
            copilot.session.emit("user.message", echo);
            copilot.session.say("Late answer");
            copilot.session.idle();
            yield* Effect.promise(() => aborted.promise);
          }
          copilot.onSend = (session, message) => {
            if (timing === "before acknowledgement") {
              session.emit("user.message", echo);
              session.say("Late answer");
            }
            session.readPrompt(message);
            if (timing === "after acknowledgement") session.emit("user.message", echo);
            if (timing === "as a separate run after acknowledgement") {
              session.emit("user.message", { ...echo, delivery: "idle" });
              session.say("Late answer");
              session.idle();
            }
            session.say("Real answer");
            if (timing === "from the queue after the answer") {
              session.emit("user.message", { ...echo, delivery: "queued" });
              session.say("Late answer");
            }
            session.idle();
          };
          const next = yield* thread.turn("Also this");
          assert.equal(next.terminal.status, "completed");
          assert.equal(harness.assistantText(), "Real answer");
        }),
      ),
    );

    it.effect(
      "omits unsupported programmatic tool calling and preserves explicit settings on resume",
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { copilot, thread } = yield* open({});
            yield* thread.turn("Hello");
            const first = copilot.session;
            assert.notProperty(first.options.tools, "programmaticToolCalling");

            for (const value of [true, false, "false"]) {
              copilot.settings = { programmaticToolCalling: { value, default: false } };
              yield* thread.turn("Continue");
              const { sessionId, options } = copilot.session;
              assert.equal(sessionId, first.sessionId);
              assert.isTrue(
                copilot.session.history.some(
                  (event) => event.type === "user.message" && event.data.content === "Hello",
                ),
              );
              if (typeof value === "boolean") {
                assert.deepEqual(options.tools?.programmaticToolCalling, { enabled: value });
              } else {
                assert.notProperty(options.tools, "programmaticToolCalling");
              }
            }
          }),
        ),
    );

    it.effect("ends a turn whose prompt a hook blocked, and keeps one whose hook only failed", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({
            onSend: (session, message) => {
              session.emit("session.warning", {
                warningType: "policy_blocked",
                message: "Blocked by a hook",
                originatingMessageId: `sent:${message.clientTurnId}`,
              });
              session.emit("assistant.idle", {}, { ephemeral: true });
            },
          });
          const { terminal } = yield* thread.turn("Secret");
          assert.equal(terminal.status, "failed");
          assert.include(
            terminal.status === "failed" ? terminal.failure.message : "",
            "Blocked by a hook",
          );

          copilot.onSend = (session, message) => {
            session.readPrompt(message);
            session.emit("hook.end", {
              hookInvocationId: "hook-1",
              hookType: "preToolUse",
              success: false,
              error: { message: "exit code 1", source: "lint-plugin" },
            });
            session.emit("session.error", { errorType: "hook", message: "Hook timed out" });
            session.say("Done");
            session.idle();
          };
          assert.equal((yield* thread.turn("Work")).terminal.status, "completed");
          const notices = harness
            .events()
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
                ? [event.turnItem.message]
                : [],
            );
          assert.lengthOf(notices, 2);
          assert.include(notices[0], "lint-plugin");
        }),
      ),
    );

    it.effect("keeps a turn whose error Copilot recovered from", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("session.error", { errorType: "query", message: "Overloaded" });
              session.say("Recovered");
              session.idle();
            },
          });
          const { turn, terminal } = yield* thread.turn("Try");
          assert.equal(terminal.status, "completed");
          assert.equal(harness.assistantText(turn), "Recovered");
        }),
      ),
    );

    it.effect("compacts with the instructions after /compact instead of sending them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({});
          yield* thread.turn("hello");
          yield* thread.turn("/compact keep the schema");
          assert.include(copilot.session.calls, "compact:keep the schema");
          assert.lengthOf(
            copilot.session.calls.filter((call) => call.startsWith("send")),
            1,
          );
        }),
      ),
    );

    it.effect("keeps the time of a context reading through a /compact that reports none", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, thread } = yield* open({
            onSend: (session, message) => {
              session.readPrompt(message);
              session.emit("session.usage_info", {
                currentTokens: 195_000,
                tokenLimit: 200_000,
                messagesLength: 2,
              });
              session.say("Done");
              session.idle();
            },
          });
          const reading = () =>
            harness
              .events()
              .flatMap((event) =>
                event.type === "provider_turn.updated" ? [event.providerTurn.tokenUsage] : [],
              )
              .at(-1);
          yield* thread.turn("Fill the context");
          const measured = reading();
          assert.equal(measured?.usedTokens, 195_000);
          yield* TestClock.adjust("1 minute");
          yield* thread.turn("/compact");
          assert.deepEqual(reading(), measured);
        }),
      ),
    );

    it.effect("reopens a thread after /init suppress without sending a model prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const { turn, terminal } = yield* thread.turn("/init suppress");
          assert.equal(terminal.status, "completed");
          assert.equal(
            harness.assistantText(turn),
            "Init suggestion suppressed for this repository.",
          );
          assert.notInclude(copilot.session.calls, "send:immediate");

          const reopened = yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot), {
            cwd: CWD,
            model: "auto",
          });
          const resumed = yield* reopened.ensureThread({
            existingProviderThread: thread.currentProviderThread(),
          });
          copilot.session.skills = { init: "Write instructions" };
          const next = yield* resumed.turn("/init");
          assert.equal(reopened.assistantText(next.turn), "Reply to Write instructions");
        }),
      ),
    );

    it.effect("retries /init suppress after a failed save and a settings reload", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({});
          const fresh = yield* harness.ensureThread({
            existingProviderThread: {
              ...thread.currentProviderThread(),
              nativeThreadRef: null,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
            },
          });
          const save = vi
            .spyOn(copilot.client, "saveSession")
            .mockRejectedValueOnce(new Error("ENOENT: no such file or directory"));
          const failure = yield* Effect.flip(
            fresh.startTurn("/init suppress", {
              runtimePolicy: { runtimeMode: "full-access" },
            }),
          );
          assert.include(String(Reflect.get(failure, "cause")), "could not save");
          const original = copilot.session;
          assert.notInclude(original.calls, "init suppress");
          assert.notInclude(original.calls, "send:immediate");

          const supervised = { runtimePolicy: { runtimeMode: "approval-required" } } as const;
          yield* fresh.resume(supervised);
          assert.isTrue(original.disconnected);
          assert.equal(copilot.session.sessionId, original.sessionId);
          const retry = yield* fresh.turn("/init suppress", supervised);
          assert.equal(retry.terminal.status, "completed");
          assert.include(copilot.session.calls, "init suppress");
          yield* fresh.turn("/init suppress", supervised);
          assert.lengthOf(save.mock.calls, 2);
        }),
      ),
    );

    it.effect("declines /init suppress during a turn without changing the repository", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, thread } = yield* open({
            onSend: (session, message) => session.readPrompt(message),
          });
          const active = yield* thread.startTurn("Work");
          const declined = yield* Effect.flip(active.steer(" /INIT   SUPPRESS "));
          assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
          assert.notInclude(copilot.session.calls, "init suppress");
          copilot.session.idle();
          assert.equal((yield* active.awaitTerminal()).status, "completed");
          const save = vi.spyOn(copilot.client, "saveSession");
          yield* thread.turn("/init suppress");
          assert.include(copilot.session.calls, "init suppress");
          assert.lengthOf(save.mock.calls, 0);
        }),
      ),
    );

    it.effect("sends a mentioned skill's instructions with the prompt", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent: Array<CopilotMessageOptions> = [];
          const { copilot, thread } = yield* open({
            onSend: (session, message) => {
              sent.push(message);
              session.reply(message, "ok");
            },
          });
          yield* thread.turn("hello");
          copilot.session.skills = { review: "REVIEW INSTRUCTIONS" };
          yield* thread.turn("Please $review this");
          yield* thread.turn("Pay $unknown nothing");
          assert.include(sent[1]?.prompt, "REVIEW INSTRUCTIONS");
          assert.equal(sent[1]?.displayPrompt, "Please $review this");
          assert.equal(sent[2]?.prompt, "Pay $unknown nothing");
        }),
      ),
    );

    it.effect("does not load a skill named only in handed-off history", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sent: Array<CopilotMessageOptions> = [];
          const { copilot, thread } = yield* open({
            onSend: (session, message) => {
              sent.push(message);
              session.reply(message, "ok");
            },
          });
          yield* thread.turn("hello");
          copilot.session.skills = { deploy: "DEPLOY INSTRUCTIONS", review: "REVIEW INSTRUCTIONS" };
          const userText = "$review this";
          const text = `Earlier conversation:\nUser: $deploy the release\n\nUser message:\n${userText}`;
          yield* thread.turn(text, { inlineContextLength: text.length - userText.length });
          assert.include(sent[1]?.prompt, "REVIEW INSTRUCTIONS");
          assert.notInclude(sent[1]?.prompt, "DEPLOY INSTRUCTIONS");
        }),
      ),
    );

    it.effect("registers saved models before a session runs on them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const providers = new Set<string>();
          const models = new Set<string>();
          let current = "auto";
          // The runtime's own rules: it knows no saved model by itself and takes a provider once.
          const session = {
            sessionId: "saved-session",
            rpc: {
              provider: {
                add: async (added: {
                  readonly providers: ReadonlyArray<{ readonly name: string }>;
                  readonly models: ReadonlyArray<{
                    readonly provider: string;
                    readonly id: string;
                  }>;
                }) => {
                  for (const { name } of added.providers) {
                    if (providers.has(name)) throw new Error(`Duplicate BYOK provider "${name}"`);
                    providers.add(name);
                  }
                  for (const { provider, id } of added.models) {
                    if (!providers.has(provider)) throw new Error(`Unknown provider "${provider}"`);
                    models.add(`${provider}/${id}`);
                  }
                },
              },
              model: {
                switchTo: async ({ modelId }: { readonly modelId: string }) => {
                  if (!models.has(modelId)) throw new Error(`"${modelId}" is not registered`);
                  current = modelId;
                  return { status: "applied" };
                },
              },
            },
          };
          const saved = {
            providers: [{ provider: { name: "gateway", baseUrl: "https://gateway.test/v1" } }],
            models: [
              { provider: "gateway", id: "team/large" },
              { provider: "gateway", id: "small" },
            ],
          };
          const client = CopilotClient.prototype;
          const spies = [
            vi.spyOn(client, "start").mockResolvedValue(undefined),
            vi.spyOn(client, "stop").mockResolvedValue(undefined as never),
            vi
              .spyOn(client, "rpc", "get")
              .mockReturnValue({ providers: { config: { read: async () => saved } } } as never),
            vi.spyOn(client, "createSession").mockImplementation(async ({ model }) => {
              if (model?.includes("/")) throw new Error(`Model "${model}" is not available`);
              return session as never;
            }),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore();
            }),
          );

          const copilot = yield* (yield* CopilotSdk).open({
            binaryPath: process.execPath,
            environment: {},
            cwd: CWD,
          });
          const opened = yield* Effect.promise(() =>
            copilot.createSession({ sessionId: "saved-session", model: "gateway/team/large" }),
          );
          assert.equal(current, "gateway/team/large");
          yield* Effect.promise(() => opened.switchModel("gateway/small", {}));
          assert.equal(current, "gateway/small");
        }),
      ),
    );

    it.effect("offers the reasoning levels providers.json gives a saved model", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const model = { provider: "azure", id: "gpt-6-luna", maxPromptTokens: 922_000 };
          const provider = { name: "azure", baseUrl: "https://gateway.test/v1" };
          const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
          yield* (yield* FileSystem.FileSystem).writeFileString(
            (yield* Path.Path).join(home, "providers.json"),
            JSON.stringify({
              providers: [provider],
              models: [
                {
                  ...model,
                  capabilities: { supports: { vision: true, reasoning_effort: ["low", "high"] } },
                },
              ],
            }),
          );
          // Copilot CLI 1.0.129 leaves `reasoning_effort` out of what it reads back.
          const read = {
            providers: [{ provider }],
            models: [{ ...model, capabilities: { supports: { vision: true } } }],
          };
          const client = CopilotClient.prototype;
          const spies = [
            vi.spyOn(client, "start").mockResolvedValue(undefined),
            vi.spyOn(client, "stop").mockResolvedValue(undefined as never),
            vi
              .spyOn(client, "rpc", "get")
              .mockReturnValue({ providers: { config: { read: async () => read } } } as never),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const spy of spies) spy.mockRestore();
            }),
          );

          const copilot = yield* (yield* CopilotSdk).open({
            binaryPath: process.execPath,
            environment: { COPILOT_HOME: home },
            cwd: CWD,
          });
          const [listed] = copilotProviderModels(
            yield* Effect.promise(() => copilot.ownModels()),
            [],
          );
          assert.equal(listed?.slug, "azure/gpt-6-luna");
          const reasoning = listed?.capabilities?.optionDescriptors?.find(
            ({ id }) => id === "reasoningEffort",
          );
          assert.deepEqual(
            reasoning?.type === "select" ? reasoning.options.map(({ id }) => id) : [],
            ["low", "high"],
          );
        }),
      ),
    );
  });
});
