import { ProviderInstanceId } from "@t3tools/contracts";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makePiAdapterV2, PI_PROVIDER } from "./adapter.ts";
import type { PiRpcRecord } from "./rpc.ts";

const decodeJsonLine = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const FAKE_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/contract.jsonl";
/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;

interface PiContractFakeOptions {
  readonly hangGetState?: Deferred.Deferred<void>;
  readonly onPrompt?: (
    record: PiRpcRecord,
    emit: (event: PiRpcRecord) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly onSteer?: (
    record: PiRpcRecord,
    emit: (event: PiRpcRecord) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly onAbort?: (emit: (event: PiRpcRecord) => Effect.Effect<void>) => Effect.Effect<void>;
  readonly onExtensionUiResponse?: (
    record: PiRpcRecord,
    emit: (event: PiRpcRecord) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

const makePiContractFake = Effect.fn("PiContract.makeFake")(function* (
  options: PiContractFakeOptions = {},
) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  let stdinBuffer = "";
  let streaming = false;
  let sessionCounter = 0;
  let sessionFile = FAKE_SESSION_FILE;

  const emit = (record: PiRpcRecord) =>
    Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`)).pipe(
      Effect.asVoid,
    );

  const emitCompletedTextTurn = (text: string) =>
    Effect.gen(function* () {
      streaming = true;
      yield* emit({ type: "agent_start" });
      yield* emit({
        type: "message_start",
        message: { role: "assistant", content: [] },
      });
      yield* emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: text },
      });
      yield* emit({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" },
      });
      streaming = false;
      yield* emit({ type: "agent_end", messages: [], willRetry: false });
      yield* emit({ type: "agent_settled" });
    });

  const handleRecord = Effect.fn("PiContract.handleRecord")(function* (record: PiRpcRecord) {
    const type = String(record["type"] ?? "");
    const base = {
      type: "response",
      id: record["id"],
      command: type,
      success: true,
    };

    switch (type) {
      case "get_state": {
        if (options.hangGetState !== undefined) {
          yield* Deferred.succeed(options.hangGetState, undefined);
          return;
        }
        yield* emit({
          ...base,
          data: {
            thinkingLevel: "high",
            isStreaming: streaming,
            isCompacting: false,
            steeringMode: "one-at-a-time",
            followUpMode: "one-at-a-time",
            sessionFile,
            sessionId: "00000000-0000-4000-8000-000000000002",
            autoCompactionEnabled: true,
            messageCount: 0,
            pendingMessageCount: 0,
          },
        });
        return;
      }
      case "get_available_models":
        yield* emit({ ...base, data: { models: [] } });
        return;
      case "new_session":
        sessionFile = `/fake/.pi/agent/sessions/--workspace--/contract-${++sessionCounter}.jsonl`;
        yield* emit({ ...base, data: { cancelled: false } });
        return;
      case "clear_queue":
        yield* emit({ ...base, data: { steering: [], followUp: [] } });
        return;
      case "prompt": {
        const message = String(record["message"] ?? "");
        if (message.startsWith("/")) {
          yield* emit({ ...base, data: { disposition: "handled" } });
          return;
        }
        if (streaming && record["streamingBehavior"] === "steer") {
          yield* emit({ ...base, data: { disposition: "queued" } });
          if (options.onSteer !== undefined) {
            yield* options.onSteer(record, emit);
          }
          return;
        }
        yield* emit(base);
        if (options.onPrompt !== undefined) {
          yield* options.onPrompt(record, emit);
        } else {
          yield* emitCompletedTextTurn(`Reply to: ${message}`);
        }
        return;
      }
      case "abort":
        yield* emit(base);
        streaming = false;
        if (options.onAbort !== undefined) {
          yield* options.onAbort(emit);
        }
        return;
      case "extension_ui_response":
        if (options.onExtensionUiResponse !== undefined) {
          yield* options.onExtensionUiResponse(record, emit);
        }
        return;
      default:
        if (typeof record["id"] === "string") {
          yield* emit(base);
        }
    }
  });

  const handleStdinChunk = Effect.fn("PiContract.handleStdinChunk")(function* (chunk: Uint8Array) {
    stdinBuffer += new TextDecoder().decode(chunk);
    while (true) {
      const newline = stdinBuffer.indexOf("\n");
      if (newline === -1) return;
      const line = stdinBuffer.slice(0, newline);
      stdinBuffer = stdinBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      yield* handleRecord(decodeJsonLine(line) as PiRpcRecord);
    }
  });

  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(FAKE_PID),
        exitCode: Deferred.await(exitCode),
        exitStatus: Deferred.await(exitCode).pipe(
          Effect.map((code) => ({ _tag: "Exited" as const, code })),
        ),
        isRunning: Deferred.isDone(exitCode).pipe(Effect.map((done) => !done)),
        kill: () =>
          Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.andThen(Queue.end(stdout)),
            Effect.asVoid,
          ),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(handleStdinChunk),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

  const adapter = yield* makePiAdapterV2({
    instanceId: ProviderInstanceId.make("pi-contract"),
    settings: {
      enabled: true,
      binaryPath: "pi",
      launchArgs: "",
      toolProfile: "auto",
      customModels: [],
    },
    environment: {},
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

  return {
    adapter,
    emit,
    emitCompletedTextTurn,
    setStreaming: (next: boolean) => {
      streaming = next;
    },
    closeStdout: Queue.end(stdout).pipe(Effect.asVoid),
  };
});

AdapterContract.suite("PiAdapterV2", {
  driver: PI_PROVIDER,
  defaultModel: "default",
  idle: () => makePiContractFake(),
  basicTurn: () => makePiContractFake(),
  multiTurn: () => makePiContractFake(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fake = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            yield* emit({ type: "agent_start" });
            yield* Deferred.succeed(started, undefined);
          }),
        onAbort: (emit) => emit({ type: "agent_settled", aborted: true }),
      });
      return { adapter: fake.adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let confirmed: unknown;
      let respondedId: unknown;
      const fake = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            yield* emit({ type: "agent_start" });
            yield* emit({
              type: "extension_ui_request",
              id: "pi-confirm-1",
              method: "confirm",
              title: "Approve command?",
              message: "Run echo hello",
            });
          }),
        onExtensionUiResponse: (record, emit) =>
          Effect.gen(function* () {
            respondedId = record["id"];
            confirmed = record["confirmed"];
            if (respondedId !== "pi-confirm-1") {
              return;
            }
            yield* emit({
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Approved in Pi" }],
                stopReason: "stop",
              },
            });
            yield* emit({ type: "agent_end", messages: [], willRetry: false });
            yield* emit({ type: "agent_settled" });
          }),
      });
      return {
        adapter: fake.adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (respondedId !== "pi-confirm-1" || confirmed !== true) {
              throw new Error(
                `expected Pi extension_ui_response id="pi-confirm-1" confirmed=true, got id=${String(respondedId)} confirmed=${String(confirmed)}`,
              );
            }
          }),
      };
    }),
  turnFailure: () =>
    makePiContractFake({
      onPrompt: (_record, emit) =>
        Effect.gen(function* () {
          yield* emit({ type: "agent_start" });
          yield* emit({
            type: "message_end",
            message: { role: "assistant", stopReason: "error", errorMessage: "Model failed" },
          });
          yield* emit({ type: "agent_settled" });
        }),
    }),
  usageLimitFailure: {
    unsupported: "PiAdapterV2 classifies provider errors as provider_error rather than usage_limit",
  },
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fake = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            yield* emit({ type: "agent_start" });
            yield* Deferred.succeed(started, undefined);
          }),
      });
      return {
        adapter: fake.adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fake.closeStdout,
      };
    }),
  hungOpen: () =>
    Effect.gen(function* () {
      const hanging = yield* Deferred.make<void>();
      const fake = yield* makePiContractFake({ hangGetState: hanging });
      return {
        adapter: fake.adapter,
        phase: "ensureThread" as const,
        awaitHanging: Deferred.await(hanging),
        timeoutAdvance: "16 seconds",
      };
    }),
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const fake = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            fake.setStreaming(true);
            yield* emit({ type: "agent_start" });
            yield* Deferred.succeed(started, undefined);
          }),
        onSteer: (record, emit) =>
          Effect.gen(function* () {
            fake.setStreaming(false);
            yield* emit({
              type: "message_start",
              message: {
                role: "user",
                content: [{ type: "text", text: String(record["message"] ?? "") }],
              },
            });
            yield* emit({
              type: "message_start",
              message: { role: "assistant", content: [] },
            });
            yield* emit({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "Steered in Pi" },
            });
            yield* emit({
              type: "message_end",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Steered in Pi" }],
                stopReason: "stop",
              },
            });
            yield* emit({ type: "agent_end", messages: [], willRetry: false });
            yield* emit({ type: "agent_settled" });
          }),
      });
      return {
        adapter: fake.adapter,
        awaitTurnStarted: Deferred.await(started),
      };
    }),
});
