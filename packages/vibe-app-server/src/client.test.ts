import { describe, expect, it } from "@effect/vitest";

import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as VibeClient from "./client.ts";
import * as VibeError from "./errors.ts";
import * as VibeProtocol from "./protocol.ts";

const isRequestError = Schema.is(VibeError.VibeAppServerRequestError);

const makeInMemoryStdio = Effect.fn("makeInMemoryStdio")(function* () {
  const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const output = yield* Queue.unbounded<string>();
  const decoder = new TextDecoder();
  const stdio = Stdio.make({
    args: Effect.succeed([]),
    stdin: Stream.fromQueue(input),
    stdout: () =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Queue.offer(
          output,
          typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }),
        ),
      ),
    stderr: () => Sink.drain,
  });
  return { stdio, input, output };
});

const encoder = new TextEncoder();
const serverLine = (input: Queue.Enqueue<Uint8Array>, payload: unknown) =>
  Queue.offer(input, encoder.encode(`${JSON.stringify(payload)}\n`));

const fakeServer = (
  output: Queue.Queue<string>,
  input: Queue.Enqueue<Uint8Array>,
  seenRequests: Array<{ method: string; params: unknown }>,
): Effect.Effect<never> =>
  Effect.forever(
    Effect.gen(function* () {
      const line = yield* Queue.take(output);
      const message = VibeProtocol.parseJsonRpcLine(line);
      if (!message || !VibeProtocol.isJsonRpcRequest(message)) return;
      seenRequests.push({ method: message.method, params: message.params });
      switch (message.method) {
        case "initialize":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: { serverInfo: { name: "vibe-app-server", version: "9.9.9" }, processId: 42 },
          });
        case "account/read":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              account: {
                status: "ready",
                plan: { kind: "chat", name: "PRO", title: "Pro" },
                budget: {
                  usagePercentage: 12.5,
                  resetAt: "2026-12-01T00:00:00Z",
                  paygEnabled: false,
                },
              },
            },
          });
        case "voice/transcribeStart":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: { ok: true },
          });
        case "voice/transcribeStop":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: { ok: true, text: "" },
          });
        case "voice/transcribeCancel":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: { ok: true },
          });
        case "session/stop":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: "conflict", message: "no session" },
          });
        case "session/list":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              items: [{ id: "s1", tokenUsage: { inputTokens: 120, cachedInputTokens: 90 } }],
            },
          });
        case "session/history/list":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: { items: [{ id: "entry-1" }], nextCursor: "c2" },
          });
        case "session/suggestPrompt":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: { text: "Run the tests" },
          });
        case "session/compact":
          return yield* serverLine(input, {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              summary: "Keep the layout fix.",
              state: { session: { id: "s1" } },
              sessionLog: {},
            },
          });
        default:
          yield* serverLine(input, {
            jsonrpc: "2.0",
            method: "turn/started",
            params: { eventId: 1, sessionId: "s1" },
          });
          return yield* serverLine(input, { jsonrpc: "2.0", id: message.id, result: {} });
      }
    }),
  );

describe("VibeAppServerClient over in-memory stdio", () => {
  it.effect("accepts split replies and releases requests when a frame exceeds the limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const protocol = yield* VibeProtocol.makeVibeAppServerProtocol({
          stdio,
          maxFrameChars: 80,
          onRequest: ({ method }) => Effect.succeed(method === "zero" ? 0 : undefined),
          onNotification: () => Effect.void,
        });
        for (const [method, result] of [
          ["zero", 0],
          ["void", {}],
        ] as const) {
          yield* serverLine(input, { jsonrpc: "2.0", id: 5, method });
          expect(VibeProtocol.parseJsonRpcLine(yield* Queue.take(output))).toEqual({
            jsonrpc: "2.0",
            id: 5,
            result,
          });
        }
        const complete = yield* Effect.forkScoped(protocol.request("complete"));
        const request = VibeProtocol.parseJsonRpcLine(yield* Queue.take(output));
        if (!request || !VibeProtocol.isJsonRpcRequest(request)) throw new Error("Missing request");
        const reply = JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true } });
        yield* Queue.offer(input, encoder.encode(reply.slice(0, 20)));
        yield* Queue.offer(input, encoder.encode(`${reply.slice(20)}\n`));
        expect(yield* Fiber.join(complete)).toEqual({ ok: true });

        const pending = yield* Effect.forkScoped(Effect.result(protocol.request("pending")));
        yield* Queue.take(output);
        yield* Queue.offer(input, encoder.encode(" ".repeat(80)));
        yield* Queue.offer(input, encoder.encode(" "));
        expect(yield* Fiber.join(pending)).toMatchObject({ failure: { code: "terminated" } });
        expect(yield* Effect.flip(protocol.awaitTermination)).toMatchObject({
          detail: "Vibe app-server response exceeded the frame size limit.",
        });
      }),
    ),
  );

  it.effect.each(["stdout closes", "child exits"] as const)(
    "releases pending requests when %s",
    (mode) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { stdio, input, output } = yield* makeInMemoryStdio();
          const exit = yield* Deferred.make<VibeError.VibeAppServerError>();
          const client = yield* VibeClient.make(stdio, Deferred.await(exit));
          const malformed = yield* Effect.forkScoped(Effect.result(client.request("malformed")));
          const first = VibeProtocol.parseJsonRpcLine(yield* Queue.take(output));
          if (!first || !VibeProtocol.isJsonRpcRequest(first)) throw new Error("Missing request");
          yield* serverLine(input, { jsonrpc: "2.0", id: first.id });
          expect(yield* Fiber.join(malformed)).toMatchObject({
            failure: { _tag: "VibeAppServerProtocolError" },
          });

          const healthy = yield* Effect.forkScoped(client.request("healthy"));
          const second = VibeProtocol.parseJsonRpcLine(yield* Queue.take(output));
          if (!second || !VibeProtocol.isJsonRpcRequest(second)) throw new Error("Missing request");
          yield* Queue.offer(input, encoder.encode("not json\n"));
          yield* serverLine(input, { jsonrpc: "2.0", id: second.id, result: null });
          expect(yield* Fiber.join(healthy)).toBeNull();

          const pending = yield* Effect.forkScoped(Effect.result(client.request("pending")));
          yield* Queue.take(output);
          if (mode === "stdout closes") yield* Queue.end(input);
          else
            yield* Deferred.succeed(
              exit,
              new VibeError.VibeAppServerTerminatedError({ exitCode: 1 }),
            );
          expect(yield* Fiber.join(pending)).toMatchObject({ failure: { code: "terminated" } });
          const termination = yield* Effect.flip(client.awaitTermination);
          if (mode === "stdout closes") {
            expect(termination).toMatchObject({ detail: "vibe-app-server stdio ended" });
          } else {
            expect(termination).toMatchObject({ exitCode: 1 });
          }
          expect(yield* Effect.flip(client.initialized())).toMatchObject({ code: "terminated" });
          expect(yield* Effect.result(client.request("late"))).toMatchObject({
            failure: { method: "late", code: "terminated" },
          });
        }),
      ),
  );

  it.effect("round-trips typed requests, dispatches notifications, maps errors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const seenRequests: Array<{ method: string; params: unknown }> = [];
        yield* Effect.forkScoped(fakeServer(output, input, seenRequests));
        const client = yield* VibeClient.make(stdio);

        const turnStarted = yield* Deferred.make<unknown>();
        yield* client.handleUnknownServerNotification((method, params) =>
          method === "turn/started"
            ? Deferred.succeed(turnStarted, params).pipe(Effect.asVoid)
            : Effect.void,
        );

        const init = yield* client.initialize({ clientName: "test", clientVersion: "0.0.0" });
        expect(init.serverInfo.version).toBe("9.9.9");
        yield* client.initialized();

        const account = yield* client.accountRead("s1");
        // `initialized` is a notification: the fake server records only frames that carry an id.
        expect(seenRequests.map((request) => request.method)).toEqual([
          "initialize",
          "account/read",
        ]);
        expect(account.status).toBe("ready");
        expect(account.budget?.usagePercentage).toBe(12.5);
        expect((yield* client.sessionList()).items[0]?.tokenUsage?.cachedInputTokens).toBe(90);
        expect(yield* client.sessionSuggestPrompt({ sessionId: "s1" })).toEqual({
          text: "Run the tests",
        });
        expect(
          yield* client.sessionCompact({ sessionId: "s1", extraInstructions: "Keep decisions" }),
        ).toMatchObject({ summary: "Keep the layout fix.", state: { session: { id: "s1" } } });
        expect(
          seenRequests.find((request) => request.method === "session/compact")?.params,
        ).toEqual({
          sessionId: "s1",
          extraInstructions: "Keep decisions",
        });
        expect(yield* client.voiceTranscribeStart({ sessionId: "s1", language: "en" })).toEqual({
          ok: true,
        });
        expect(yield* client.voiceTranscribeStop({ sessionId: "s1" })).toEqual({
          ok: true,
          text: "",
        });
        expect(yield* client.voiceTranscribeCancel({ sessionId: "s1" })).toEqual({ ok: true });
        expect(
          seenRequests.find((request) => request.method === "voice/transcribeStart")?.params,
        ).toEqual({ sessionId: "s1", language: "en" });

        // JSON-RPC error surfaces as a typed request error with method attached.
        const outcome = yield* Effect.result(client.sessionStop({ sessionId: "s1" }));
        const requestError =
          Result.isFailure(outcome) && isRequestError(outcome.failure)
            ? outcome.failure
            : undefined;
        expect(requestError?._tag).toBe("VibeAppServerRequestError");
        expect(requestError?.method).toBe("session/stop");
        expect(requestError?.code).toBe("conflict");
        expect(requestError?.message).toBe("Vibe app-server request failed.");
        expect(requestError?.cause).toMatchObject({ message: "no session" });

        // Unknown method triggers the notification path on the fake server.
        yield* client.sessionDelete("s1");
        expect(yield* Deferred.await(turnStarted)).toEqual({ eventId: 1, sessionId: "s1" });

        // Pagination goes under `page`, and callback answers nest `{ callbackId, output }` in `result`.
        const history = yield* client.sessionHistoryList({
          sessionId: "s1",
          limit: 5,
          cursor: "c1",
        });
        expect(history).toEqual({ items: [{ id: "entry-1" }], nextCursor: "c2" });
        yield* client.callbackResult({
          sessionId: "s1",
          callbackId: "cb1",
          result: { outcome: "approved" },
        });
        const historyReq = seenRequests.find((r) => r.method === "session/history/list");
        expect(historyReq?.params).toEqual({ sessionId: "s1", page: { limit: 5, cursor: "c1" } });
        const callbackReq = seenRequests.find((r) => r.method === "callback/result");
        expect(callbackReq?.params).toEqual({
          sessionId: "s1",
          result: { callbackId: "cb1", output: { outcome: "approved" } },
        });
      }),
    ),
  );
});
