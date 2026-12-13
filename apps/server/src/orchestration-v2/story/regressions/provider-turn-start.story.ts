import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";

import { outputInstructions } from "../../runOutput.ts";
import { StepFailed } from "../Report.ts";
import { Provider, Story, Thread } from "../Story.ts";
import { type CommandBuilder, projectionOf } from "../ThreadCommands.ts";

const scripted = Story.make({
  name: "provider-turn-start-errors",
  providers: { codex: { scriptOpenSession: true, scriptResumeThread: true } },
});
const retryDelays = [100, 200, 400, 800].map(Duration.millis);

const retryLastRun = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: "retry last run",
  threadId,
  build: Effect.fn("Story.Thread.retryLastRun")(function* (ctx, tid) {
    const { runs } = yield* projectionOf(ctx.orchestrator, tid);
    const source = runs.at(-1);
    if (source === undefined) {
      return yield* new StepFailed({ message: `retryLastRun: ${tid} has no runs` });
    }
    return {
      type: "message.dispatch",
      commandId: ctx.nextCommandId("retry"),
      threadId: tid,
      messageId: ctx.nextMessageId("retry"),
      text: "",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      manualContinuationOfRunId: source.id,
      createdBy: "user",
      creationSource: "web",
    };
  }),
});

const sendWithSchema = (
  threadId: ThreadId,
  text: string,
  outputSchema: Readonly<Record<string, Schema.Json>>,
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `send with outputSchema (${text})`,
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "message.dispatch",
      commandId: ctx.nextCommandId("send-schema"),
      threadId: tid,
      messageId: ctx.nextMessageId("send-schema"),
      text,
      attachments: [],
      outputSchema,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }),
});

const openError = (requiresSignIn = false) =>
  Story.fail(
    Provider.openSession,
    ({ driver, providerSessionId }) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId,
        ...(requiresSignIn ? { requiresSignIn: true } : {}),
        cause: new Error("Session initialization failed"),
      }),
  );

const assertStartupFailure = (thread: ThreadId, title: string) =>
  Story.projection(thread, ({ attempts, nodes, runs, turnItems }) => {
    assert.equal(runs.at(-1)?.status, "failed");
    assert.isNull(runs.at(-1)?.startedAt);
    assert.equal(attempts.at(-1)?.status, "failed");
    assert.isNull(attempts.at(-1)?.startedAt);
    assert.equal(nodes.find((node) => node.id === runs.at(-1)?.rootNodeId)?.status, "failed");
    assert.equal(turnItems.findLast((item) => item.type === "error")?.title, title);
  });

describe("Regressions: Provider turn startup", () => {
  it.effect(
    "[#16367] fails immediately without retrying when opening a session requires sign-in",
    () => {
      const thread = Thread.ref("session-open-sign-in");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Start my work")),
        Story.call(Provider.openSession, { threadId: thread }),
        openError(true),
        Story.advance("2 seconds"),
        assertStartupFailure(thread, "Provider session failed to open"),
      );
    },
  );

  it.effect("[PR #21045] does not replace a native conversation held by another client", () => {
    const thread = Thread.ref("native-in-use");
    const detail = "This conversation is open in another Codex client.";
    const held = [
      Story.call(Provider.resumeThread, {
        threadId: thread,
        nativeThreadId: `native:codex:${thread}`,
      }),
      Story.fail(
        Provider.resumeThread,
        ({ driver, providerThreadId }) =>
          new ProviderAdapter.ProviderAdapterThreadInUseError({
            driver,
            providerThreadId,
            detail,
            cause: new Error("Native conversation already has a writer"),
          }),
      ),
    ];
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Establish conversation")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, "Establish conversation"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),

      Story.when(Thread.send(thread, "Continue here")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      held,
      ...retryDelays.map((delay) => [Story.advance(delay), ...held]),
      Story.runs(thread, ["completed", "failed"]),
      Story.projection(thread, ({ contextHandoffs, providerThreads, turnItems }) => {
        assert.deepEqual(
          providerThreads.map((item) => item.nativeThreadRef?.nativeId),
          [`native:codex:${thread}`],
        );
        assert.isEmpty(contextHandoffs);
        assert.equal(turnItems.findLast((item) => item.type === "error")?.failure?.message, detail);
      }),
    );
  });

  it.effect("[PR #15784] drops stale startup work after stop", () => {
    const thread = Thread.ref("stale-start-stop");
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Original")),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.when(Thread.stop(thread)),
      Story.projection(thread, ({ runs, providerThreads, providerTurns }) => {
        assert.equal(runs[0]?.status, "interrupted");
        assert.isNull(providerThreads[0]?.nativeThreadRef);
        assert.isEmpty(providerTurns);
      }),
    );
  });

  it.effect(
    "resends the original request when a failed run without native resume left no output",
    () => {
      const thread = Thread.ref("retry-no-output");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(thread, "Original request"),
        Story.emit(Provider.turnFailed(thread, { message: "Stream dropped" })),

        Story.when(retryLastRun(thread)),
        Story.turnStarts(thread, "Original request"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["failed", "completed"]),
      );
    },
  );

  it.effect.each(["assistant", "tool"] as const)(
    "prompts continuation when the failed run without native resume produced output: %s",
    (failedSourceOutput) => {
      const thread = Thread.ref(`retry-with-${failedSourceOutput}`);
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(thread, "Original request"),
        Story.emit(
          failedSourceOutput === "assistant"
            ? Provider.assistantMessage(thread, "I started on it.")
            : Provider.commandItem(thread, { id: "tool-1", command: "ls", status: "completed" }),
        ),
        Story.emit(Provider.turnFailed(thread, { message: "Stream dropped" })),

        Story.when(retryLastRun(thread)),
        Story.turnStarts(thread, "Continue where you left off."),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["failed", "completed"]),
      );
    },
  );

  it.effect(
    "walks a failed retry chain back to the original request when nothing produced output",
    () => {
      const thread = Thread.ref("retry-chain-no-output");
      return scripted(
        Story.when(Thread.create(thread)),
        Story.when(Thread.send(thread, "Original request")),
        Story.call(Provider.openSession, { threadId: thread }),
        Story.succeed(Provider.openSession),
        Story.turnStarts(thread, "Original request"),
        Story.emit(Provider.turnFailed(thread, { message: "First failure" })),

        Story.when(retryLastRun(thread)),
        Story.turnStarts(thread, "Original request"),
        Story.emit(Provider.turnFailed(thread, { message: "Second failure" })),

        Story.when(retryLastRun(thread)),
        Story.turnStarts(thread, "Original request"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["failed", "failed", "completed"]),
      );
    },
  );

  it.effect.each([
    { producedOutput: false, expected: "Original request" },
    { producedOutput: true, expected: "Continue where you left off." },
  ])("keeps the output instructions after the retry prompt: %j", ({ producedOutput, expected }) => {
    const outputSchema = { type: "object" };
    const instructions = outputInstructions(outputSchema);
    const thread = Thread.ref(`retry-output-schema-${String(producedOutput)}`);
    return scripted(
      Story.when(Thread.create(thread)),
      Story.when(sendWithSchema(thread, "Original request", outputSchema)),
      Story.call(Provider.openSession, { threadId: thread }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(thread, `Original request\n\n${instructions}`),
      ...(producedOutput
        ? [Story.emit(Provider.assistantMessage(thread, "I started on it."))]
        : []),
      Story.emit(Provider.turnFailed(thread, { message: "Stream dropped" })),

      Story.when(retryLastRun(thread)),
      Story.turnStarts(thread, `${expected}\n\n${instructions}`),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["failed", "completed"]),
    );
  });
});
