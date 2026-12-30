import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import {
  COPILOT_TEST_LAYER,
  FakeCopilotRuntime,
  makeFakeCopilotAdapter,
  type FakeCopilotSession,
} from "./fakeCopilotSdk.ts";
import type { CopilotMessageOptions } from "./sdk.ts";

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
  );
};

const startBackgroundAgent = (session: FakeCopilotSession, message: CopilotMessageOptions) => {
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
      { name: "Copilot's own sign-in", instance: {}, expected: undefined },
      {
        name: "an instance token",
        instance: { COPILOT_GITHUB_TOKEN: "copilot-token" },
        expected: "repository-token",
      },
    ])("a repository's GitHub login never replaces $name", ({ instance, expected }) =>
      Effect.gen(function* () {
        const copilot = new FakeCopilotRuntime();
        yield* AdapterHarness.open(yield* makeFakeCopilotAdapter(copilot, instance), {
          cwd: CWD,
          runtimePolicy: { environment: { GH_TOKEN: Redacted.make("repository-token") } },
        });
        assert.strictEqual(copilot.environment.GH_TOKEN, expected);
      }),
    );

    it.effect("Stop ends the agents a turn left running and shows no wake for them", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { copilot, harness, thread } = yield* open({ onSend: startBackgroundAgent });
          const { turn } = yield* thread.turn("Launch an agent");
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
      { mode: "approval-required", file: `${CWD}/a.ts`, humanOnly: false, asks: true },
      { mode: "auto-accept-edits", file: `${CWD}/a.ts`, humanOnly: false, asks: false },
      { mode: "auto-accept-edits", file: "/work/project-other/a.ts", humanOnly: false, asks: true },
      { mode: "auto-accept-edits", file: "../secrets/a.ts", humanOnly: false, asks: true },
      { mode: "full-access", file: "/elsewhere/a.ts", humanOnly: false, asks: false },
      { mode: "full-access", file: `${CWD}/a.ts`, humanOnly: true, asks: true },
    ] as const)(
      "$mode writing $file, human only: $humanOnly, asks: $asks",
      ({ mode, file, humanOnly, asks }) =>
        Effect.scoped(
          Effect.gen(function* () {
            let result: string | undefined;
            const { harness, thread } = yield* open({
              runtimeMode: mode,
              onSend: (session, message) => {
                session.readPrompt(message);
                void askToWrite(session, file, humanOnly).then((answer) => {
                  result = answer?.kind;
                  session.idle();
                });
              },
            });
            const turn = yield* thread.startTurn("Write it");
            if (asks) {
              const pending = yield* turn.awaitRequest();
              yield* turn.respond({ requestId: pending.id, decision: "decline" });
            }
            yield* turn.awaitTerminal();
            assert.equal(harness.requests().length > 0, asks);
            assert.equal(result, asks ? "reject" : "approve-once");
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

          yield* thread.fork({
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
        }),
      ),
    );

    it.effect("reports a steer Copilot never read as undelivered when the turn is stopped", () =>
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

          // Copilot then reads it anyway, but T3 has already sent it again as the next turn.
          copilot.session.emit("user.message", { content: "Also this", clientTurnId: messageId });
          copilot.session.say("Late answer");
          copilot.session.idle();
          copilot.onSend = (session, message) => session.reply(message, "Real answer");
          const next = yield* thread.turn("Also this");
          assert.equal(next.terminal.status, "completed");
          assert.notInclude(harness.assistantText(), "Late answer");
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
  });
});
