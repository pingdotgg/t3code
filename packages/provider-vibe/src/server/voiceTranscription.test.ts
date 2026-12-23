import { expect, it } from "@effect/vitest";
import type { ProviderVoiceTranscriptionEvent } from "@t3tools/provider-core/server/voiceTranscription";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { VibeSettings } from "../settings.ts";
import { makeVibeVoiceTranscription } from "./voiceTranscription.ts";

type FakeMessage = { readonly method: string; readonly params: Record<string, unknown> };
type FakeReply = (
  | { readonly result: unknown }
  | { readonly error: { readonly code: string; readonly message: string } }
) & { readonly notifications?: ReadonlyArray<FakeMessage> };

const fakeVibeProcess = Effect.fn("fakeVibeProcess")(function* (
  reply: (method: string, params: Record<string, unknown>) => FakeReply | undefined,
) {
  const encoder = new TextEncoder();
  const frame = (message: object) =>
    encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let activeStdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const seenRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let processCount = 0;
  const spawner = ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      processCount++;
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      activeStdout = stdout;
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
      );
      const sendToProcess = (message: object) => Queue.offer(stdout, frame(message));
      const decoder = new TextDecoder();
      let buffer = "";
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(900_000_000 + processCount),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(true),
        kill: () => Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.gen(function* () {
            buffer += decoder.decode(chunk, { stream: true });
            while (buffer.includes("\n")) {
              const end = buffer.indexOf("\n");
              const message = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>;
              buffer = buffer.slice(end + 1);
              if (!("id" in message) || !("method" in message)) continue;
              const method = String(message["method"]);
              const params = (message["params"] ?? {}) as Record<string, unknown>;
              seenRequests.push({ method, params });
              const custom = reply(method, params);
              if (custom) {
                for (const pushed of custom.notifications ?? []) {
                  yield* sendToProcess(pushed);
                }
                if ("error" in custom) {
                  yield* sendToProcess({ id: message["id"], error: custom.error });
                } else {
                  yield* sendToProcess({ id: message["id"], result: custom.result });
                }
                continue;
              }
              let result: unknown = {};
              if (method === "initialize") {
                result = { serverInfo: { name: "vibe-app-server", version: "3.2.9" } };
              }
              if (method === "session/start") {
                result = { state: { session: { id: "native-session" } } };
              }
              yield* sendToProcess({ id: message["id"], result });
            }
          }),
        ),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  const send = (message: FakeMessage) => Queue.offer(activeStdout, frame(message));
  const service = makeVibeVoiceTranscription({
    settings: defaultVibeSettings,
    environment: {},
    spawner,
  });
  return { service, seenRequests, send };
});

const defaultVibeSettings = Schema.decodeSync(VibeSettings)({});
const startReply = { result: { ok: true } } as const;
const cancelReply = { result: { ok: true } } as const;

it.effect("orders deltas before the final transcript and cancels when its scope closes", () =>
  Effect.gen(function* () {
    const { service, seenRequests, send } = yield* fakeVibeProcess((method) => {
      if (method === "voice/transcribeStart") return startReply;
      if (method === "voice/transcribeCancel") return cancelReply;
      if (method === "voice/transcribeStop") {
        return {
          result: { ok: true, text: "" },
          notifications: [{ method: "voice/transcriptionDelta", params: { text: " world" } }],
        };
      }
      return undefined;
    });
    const scope = yield* Scope.make();
    const stream = yield* service.start({ cwd: "/tmp", language: "en" }).pipe(Scope.provide(scope));
    const events = yield* Queue.unbounded<ProviderVoiceTranscriptionEvent>();
    yield* stream.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkIn(scope),
    );

    yield* send({ method: "voice/transcriptionDelta", params: { text: "hello" } });
    expect(yield* Queue.take(events)).toEqual({ type: "delta", text: "hello" });
    yield* stream.stop;
    expect(yield* Queue.take(events)).toEqual({ type: "delta", text: " world" });
    expect(yield* Queue.take(events)).toEqual({ type: "finished", text: "hello world" });
    expect(
      seenRequests.find((request) => request.method === "voice/transcribeStart")?.params,
    ).toEqual({ sessionId: "native-session", language: "en" });

    yield* Scope.close(scope, Exit.void);
    expect(seenRequests.map((request) => request.method)).toContain("voice/transcribeCancel");
    expect(seenRequests.map((request) => request.method)).toContain("session/delete");
  }),
);

it.effect("surfaces start failures and asynchronous transcription errors", () =>
  Effect.gen(function* () {
    const starting = yield* fakeVibeProcess((method) =>
      method === "voice/transcribeStart"
        ? { result: { ok: false, error: "No microphone" } }
        : method === "voice/transcribeCancel"
          ? cancelReply
          : undefined,
    );
    const startFailure = yield* Effect.flip(
      starting.service.start({ cwd: "/tmp", language: "auto" }).pipe(Effect.scoped),
    );
    expect(startFailure.detail).toBe("No microphone");

    const running = yield* fakeVibeProcess((method) => {
      if (method === "voice/transcribeStart") return startReply;
      if (method === "voice/transcribeCancel") return cancelReply;
      return undefined;
    });
    const scope = yield* Scope.make();
    const stream = yield* running.service
      .start({ cwd: "/tmp", language: "auto" })
      .pipe(Scope.provide(scope));
    const events = yield* Queue.unbounded<ProviderVoiceTranscriptionEvent>();
    yield* stream.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkIn(scope),
    );
    yield* running.send({
      method: "voice/transcriptionDelta",
      params: { error: "Mistral sign-in required" },
    });
    expect(yield* Queue.take(events)).toEqual({
      type: "error",
      message: "Mistral sign-in required",
    });
    expect((yield* Effect.flip(stream.stop)).detail).toBe("Mistral sign-in required");
    yield* Scope.close(scope, Exit.void);
  }),
);
