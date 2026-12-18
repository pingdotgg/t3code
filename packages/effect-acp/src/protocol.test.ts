import * as PlatformError from "effect/PlatformError";
import * as AcpError from "./errors.ts";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { it, assert, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as AcpSchema from "./schema.ts";
import * as AcpProtocol from "./protocol.ts";
import {
  encodeJsonl,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResponse,
} from "./_internal/shared.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";

const SessionCancelNotification = jsonRpcNotification(
  "session/cancel",
  AcpSchema.CancelNotification,
);
const SessionUpdateNotification = jsonRpcNotification(
  "session/update",
  AcpSchema.SessionNotification,
);
const ElicitationCompleteNotification = jsonRpcNotification(
  "elicitation/complete",
  AcpSchema.CompleteElicitationNotification,
);
const RequestPermissionRequest = jsonRpcRequest(
  "session/request_permission",
  AcpSchema.RequestPermissionRequest,
);
const RequestPermissionResponse = jsonRpcResponse(AcpSchema.RequestPermissionResponse);
const decodeSessionCancelNotification = Schema.decodeEffect(
  Schema.fromJsonString(SessionCancelNotification),
);
const decodeRequestPermissionResponse = Schema.decodeEffect(
  Schema.fromJsonString(RequestPermissionResponse),
);
const encodeUnknownJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encoder = new TextEncoder();

it.layer(NodeServices.layer)("effect-acp protocol", (it) => {
  it.effect(
    "emits exact JSON-RPC notifications and decodes inbound session/update and elicitation completion",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio,
          serverRequestMethods: new Set(),
        });

        const notifications =
          yield* Deferred.make<ReadonlyArray<AcpProtocol.AcpIncomingNotification>>();
        yield* transport.incoming.pipe(
          Stream.take(3),
          Stream.runCollect,
          Effect.flatMap((notificationChunk) => Deferred.succeed(notifications, notificationChunk)),
          Effect.forkScoped,
        );

        yield* transport.notify("session/cancel", { sessionId: "session-1" });
        const outbound = yield* Queue.take(output);
        assert.deepEqual(yield* decodeSessionCancelNotification(outbound), {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: {
            sessionId: "session-1",
          },
        });

        const updateFrame = yield* encodeJsonl(SessionUpdateNotification, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "session-1",
            update: {
              sessionUpdate: "plan",
              entries: [
                {
                  content: "Inspect repository",
                  priority: "high",
                  status: "in_progress",
                },
              ],
            },
          },
        });
        const completionFrame = yield* encodeJsonl(ElicitationCompleteNotification, {
          jsonrpc: "2.0",
          method: "elicitation/complete",
          params: {
            elicitationId: "elicitation-1",
          },
        });

        const commandResult = {
          exit_code: null,
          signal: null,
          timed_out: false,
          termination_indeterminate: true,
        };
        const cancelledToolFrame = encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "cancelled-tool",
                status: "failed",
                command_result: commandResult,
              },
            },
          })}\n`,
        );
        // Frames split across reads, with one read ending one frame and starting the next.
        const wire = new Uint8Array([...updateFrame, ...completionFrame, ...cancelledToolFrame]);
        const splits = [10, updateFrame.length + 10, wire.length];
        let start = 0;
        for (const end of splits) {
          yield* Queue.offer(input, wire.subarray(start, end));
          start = end;
        }

        const [update, completion, cancelledTool] = yield* Deferred.await(notifications);
        assert.equal(update?._tag, "SessionUpdate");
        assert.equal(completion?._tag, "ElicitationComplete");
        assert.deepEqual(cancelledTool?.params, {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cancelled-tool",
            status: "failed",
            command_result: commandResult,
          },
        });
      }),
  );

  it.effect("keeps only recent raw notifications after their callbacks run", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const handled = yield* Deferred.make<void>();
      let handledCount = 0;
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onNotification: () =>
          Effect.sync(() => ++handledCount).pipe(
            Effect.flatMap((count) =>
              count === 64 ? Deferred.succeed(handled, undefined).pipe(Effect.asVoid) : Effect.void,
            ),
          ),
      });

      const messages = Array.from({ length: 64 }, (_, index) =>
        encodeUnknownJsonString({
          jsonrpc: "2.0",
          method: "x/performance",
          params: { index },
        }),
      );
      yield* Queue.offer(input, encoder.encode(`${messages.join("\n")}\n`));
      yield* Deferred.await(handled);

      const retained = yield* transport.incoming.pipe(Stream.take(32), Stream.runCollect);

      assert.equal(handledCount, 64);
      assert.equal(retained.length, 32);
      assert.deepEqual(retained[0]?.params, { index: 32 });
      assert.deepEqual(retained[31]?.params, { index: 63 });
    }),
  );

  // clanka once sent a usage_update without `used` and `size`. One bad update
  // must not end a session whose later updates are fine.
  it.effect("drops a session/update that fails to decode and keeps reading", () =>
    Effect.gen(function* () {
      const secret = "acp-core-notification-secret-sentinel";
      const { stdio, input } = yield* makeInMemoryStdio();
      const events: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const warnings: Array<unknown> = [];
      let terminated = false;
      let transformCalls = 0;
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logIncoming: true,
        logger: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        transformSessionUpdate: (notification) => {
          transformCalls += 1;
          return notification;
        },
        onTermination: () =>
          Effect.sync(() => {
            terminated = true;
          }),
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, fiber }) => {
              if (logLevel === "Warn")
                warnings.push(fiber.getRef(References.CurrentLogAnnotations));
            }),
          ]),
        ),
      );
      const received = yield* Deferred.make<AcpProtocol.AcpIncomingNotification>();
      yield* transport.incoming.pipe(
        Stream.runForEach((notification) => Deferred.succeed(received, notification)),
        Effect.forkScoped,
      );

      const send = (params: unknown) =>
        Queue.offer(
          input,
          encoder.encode(
            `${encodeUnknownJsonString({ jsonrpc: "2.0", method: "session/update", params })}\n`,
          ),
        );
      const malformed = {
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", cost: { amount: 1, currency: secret } },
      };
      yield* send(malformed);
      yield* send(malformed);
      yield* send({
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", used: 10, size: 100 },
      });

      const notification = yield* TestClock.withLive(
        Deferred.await(received).pipe(Effect.timeout("2 seconds")),
      );
      assert.equal(notification._tag, "SessionUpdate");
      assert.deepEqual(notification.params, {
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", used: 10, size: 100 },
      });
      assert.isFalse(terminated);
      assert.equal(transformCalls, 1);

      const decodeFailed = events.find(({ stage }) => stage === "decode_failed");
      expect(decodeFailed?.payload).toMatchObject({
        operation: "decode-notification-payload",
        method: "session/update",
        issueSummary: expect.stringContaining("update.used missing"),
      });
      assert.lengthOf(
        events.filter(({ stage }) => stage === "decode_failed"),
        2,
      );
      assert.lengthOf(warnings, 1);
      expect(warnings[0]).toMatchObject({
        issueSummary: expect.stringContaining("update.used missing"),
      });
      assert.notInclude(encodeUnknownJsonString({ decodeFailed, warnings }), secret);
    }),
  );

  it.effect("terminates when a callback on the reader dies", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        transformSessionUpdate: () => {
          throw new Error("normalizer bug");
        },
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* Queue.offer(
        input,
        encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "session-1",
              update: { sessionUpdate: "plan", entries: [] },
            },
          })}\n`,
        ),
      );

      const error = yield* TestClock.withLive(
        Deferred.await(termination).pipe(Effect.timeout("2 seconds")),
      );
      assert.instanceOf(error, AcpError.AcpTransportError);
      assert.equal((error as AcpError.AcpTransportError).operation, "read-input-stream");
    }),
  );

  // regression: #9154 notifications went out with `id` and `headers`, which Grok CLI drops
  it.effect("logs outgoing notifications when logOutgoing is enabled", () =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const events: Array<AcpProtocol.AcpProtocolLogEvent> = [];
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logOutgoing: true,
        logger: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
      });

      yield* transport.notify("session/cancel", { sessionId: "session-1" });

      // A notification must not carry `id` or `headers`. Grok CLI drops frames that do.
      assert.deepEqual(events, [
        {
          direction: "outgoing",
          stage: "decoded",
          payload: {
            _tag: "Notification",
            tag: "session/cancel",
            payload: {
              sessionId: "session-1",
            },
          },
        },
        {
          direction: "outgoing",
          stage: "raw",
          payload:
            '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"session-1"}}\n',
        },
      ]);
    }),
  );

  it.effect("skips blank lines between agent messages", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const outcome = yield* Deferred.make<string>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(outcome, error._tag).pipe(Effect.asVoid),
      });
      yield* transport.incoming.pipe(
        Stream.runForEach((notification) => Deferred.succeed(outcome, notification._tag)),
        Effect.forkScoped,
      );

      const update = encodeUnknownJsonString({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "session-1", update: { sessionUpdate: "plan", entries: [] } },
      });
      yield* Queue.offer(input, encoder.encode(`\n\r\n \t\n${update}\n\n`));

      assert.equal(yield* Deferred.await(outcome), "SessionUpdate");
    }),
  );

  it.effect("correlates extension response errors with the originating request", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      const response = yield* transport
        .request("x/private", { hello: "world" })
        .pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            id: 1,
            error: {
              _tag: "Cause",
              code: -32602,
              message: "Invalid params",
              data: [
                {
                  _tag: "Fail",
                  error: {
                    code: -32602,
                    message: "Invalid params",
                    data: { field: "hello" },
                  },
                },
              ],
            },
          })}\n`,
        ),
      );

      const error = yield* Fiber.join(response).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected extension request to fail"),
        }),
      );
      assert.instanceOf(error, AcpError.AcpRequestError);
      assert.deepInclude(error, {
        code: -32602,
        errorMessage: "Invalid params",
        method: "x/private",
        requestId: 1,
        operation: "receive-response",
      });
    }),
  );

  it.effect("preserves application error data in outgoing extension responses", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const acknowledged = yield* Deferred.make<string>();
      yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onExtRequest: () =>
          Effect.fail(AcpError.AcpRequestError.invalidParams("bad input", { field: "name" })),
        onOutgoingResponse: (requestId) =>
          Deferred.succeed(acknowledged, requestId).pipe(Effect.asVoid),
      });

      yield* Queue.offer(
        input,
        encoder.encode(
          encodeUnknownJsonString({
            jsonrpc: "2.0",
            id: "peer-1",
            method: "x/test",
            params: {},
          }) + "\n",
        ),
      );

      assert.deepEqual(JSON.parse(yield* Queue.take(output)), {
        jsonrpc: "2.0",
        id: "peer-1",
        error: { code: -32602, message: "bad input", data: { field: "name" } },
      });
      assert.equal(yield* Deferred.await(acknowledged), "peer-1");
    }),
  );

  it.effect.each([
    {
      name: "typed failure",
      cause: [{ _tag: "Fail", error: { code: -32602, message: "bad input", data: null } }],
      error: { code: -32602, message: "bad input", data: null },
    },
    {
      name: "typed failure with interruption",
      cause: [
        { _tag: "Fail", error: { code: -32602, message: "bad input", data: { field: "name" } } },
        { _tag: "Interrupt", fiberId: null },
      ],
      error: { code: -32602, message: "bad input", data: { field: "name" } },
    },
    {
      name: "defect",
      cause: [{ _tag: "Die", defect: "private defect" }],
      error: { code: -32603, message: "Internal error" },
    },
  ] as const)("emits a standard ACP error for a core $name", ({ cause, error }) =>
    Effect.gen(function* () {
      const { stdio, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      yield* transport.serverProtocol.send(0, {
        _tag: "Exit",
        requestId: 0,
        exit: { _tag: "Failure", cause },
      });

      assert.deepEqual(JSON.parse(yield* Queue.take(output)), {
        jsonrpc: "2.0",
        id: 0,
        error,
      });
    }),
  );

  it.effect("preserves zero-valued ids for inbound core client requests", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(["session/request_permission"]),
      });
      const inboundRequest = yield* Deferred.make<unknown>();

      yield* transport.serverProtocol
        .run((_clientId, message) => Deferred.succeed(inboundRequest, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      yield* Queue.offer(
        input,
        yield* encodeJsonl(RequestPermissionRequest, {
          jsonrpc: "2.0",
          id: 0,
          method: "session/request_permission",
          params: {
            sessionId: "session-1",
            title: "Allow mock action",
            subject: {
              type: "tool_call",
              toolCall: {
                toolCallId: "tool-1",
                title: "Allow mock action",
              },
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
          headers: [],
        }),
      );

      const message = yield* Deferred.await(inboundRequest);
      assert.deepEqual(message, {
        _tag: "Request",
        id: 0,
        tag: "session/request_permission",
        payload: {
          sessionId: "session-1",
          title: "Allow mock action",
          subject: {
            type: "tool_call",
            toolCall: {
              toolCallId: "tool-1",
              title: "Allow mock action",
            },
          },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        headers: [],
      });

      yield* transport.serverProtocol.send(0, {
        _tag: "Exit",
        requestId: 0,
        exit: {
          _tag: "Success",
          value: {
            outcome: {
              outcome: "selected",
              optionId: "allow",
            },
          },
        },
      });

      const outbound = yield* Queue.take(output);
      assert.deepEqual(yield* decodeRequestPermissionResponse(outbound), {
        jsonrpc: "2.0",
        id: 0,
        result: {
          outcome: {
            outcome: "selected",
            optionId: "allow",
          },
        },
      });
    }),
  );

  it.effect("acknowledges a response only after the stdout write completes", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      const releaseWrite = yield* Deferred.make<void>();
      const acknowledged = yield* Deferred.make<string>();
      const stdio = Stdio.make({
        args: Effect.succeed([]),
        stdin: Stream.never,
        stdout: () =>
          Sink.forEach(() =>
            Deferred.succeed(writeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseWrite)),
            ),
          ),
        stderr: () => Sink.drain,
      });
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onOutgoingResponse: (requestId) =>
          Deferred.succeed(acknowledged, requestId).pipe(Effect.asVoid),
      });
      const sendFiber = yield* transport.serverProtocol
        .send(0, {
          _tag: "Exit",
          requestId: "held-write",
          exit: { _tag: "Success", value: { ok: true } },
        })
        .pipe(Effect.forkScoped);

      yield* Deferred.await(writeStarted);
      assert.isUndefined(sendFiber.pollUnsafe());
      assert.isFalse(yield* Deferred.isDone(acknowledged));
      yield* Deferred.succeed(releaseWrite, undefined);
      yield* Fiber.join(sendFiber);
      assert.equal(yield* Deferred.await(acknowledged), "held-write");
    }),
  );

  it.effect("fails current, queued, and future responses when the stdout writer fails", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      const releaseFailure = yield* Deferred.make<void>();
      const failures = yield* Queue.unbounded<string>();
      const terminated = yield* Deferred.make<AcpError.AcpError>();
      const stdio = Stdio.make({
        args: Effect.succeed([]),
        stdin: Stream.never,
        stdout: () =>
          Sink.forEach(() =>
            Deferred.succeed(writeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFailure)),
              Effect.andThen(Effect.die("stdout failed")),
            ),
          ),
        stderr: () => Sink.drain,
      });
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        onOutgoingResponseFailure: (requestId) => Queue.offer(failures, requestId),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      const send = (requestId: string) =>
        transport.serverProtocol
          .send(0, {
            _tag: "Exit",
            requestId,
            exit: { _tag: "Success", value: { ok: true } },
          })
          .pipe(Effect.exit);
      const current = yield* send("current").pipe(Effect.forkScoped);
      yield* Deferred.await(writeStarted);
      const queued = yield* send("queued").pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(current.pollUnsafe());
      assert.isUndefined(queued.pollUnsafe());
      yield* Deferred.succeed(releaseFailure, undefined);
      assert.instanceOf(yield* Deferred.await(terminated), AcpError.AcpTransportError);
      yield* Fiber.join(current);
      yield* Fiber.join(queued);
      yield* send("future");

      assert.deepEqual(
        new Set(yield* Queue.takeN(failures, 3)),
        new Set(["current", "queued", "future"]),
      );
    }),
  );

  it.effect("drops agent-internal JSON-RPC responses with non-numeric request ids", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const notifications =
        yield* Deferred.make<ReadonlyArray<AcpProtocol.AcpIncomingNotification>>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
      });

      yield* transport.incoming.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.flatMap((notificationChunk) => Deferred.succeed(notifications, notificationChunk)),
        Effect.forkScoped,
      );

      yield* Queue.offer(
        input,
        encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            id: "skills-reload",
            result: {
              reloaded: true,
            },
          })}\n`,
        ),
      );
      yield* Queue.offer(
        input,
        yield* encodeJsonl(SessionUpdateNotification, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "session-1",
            update: {
              sessionUpdate: "plan",
              entries: [
                {
                  content: "Reload skills",
                  priority: "high",
                  status: "in_progress",
                },
              ],
            },
          },
        }),
      );

      const [update] = yield* Deferred.await(notifications);
      assert.equal(update?._tag, "SessionUpdate");
    }),
  );

  it.effect("fails pending and later requests when input ends before the process exits", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        terminationError: Effect.never,
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.flip, Effect.orDie, Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(input, encoder.encode('{"jsonrpc":"2.0","id":1,"result":'));
      yield* Queue.end(input);

      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, AcpError.AcpInputStreamEndedError);
      assert.strictEqual(yield* Fiber.join(pending), error);
      assert.strictEqual(
        yield* transport.request("x/test", { hello: "later" }).pipe(Effect.flip, Effect.orDie),
        error,
      );
      assert.strictEqual(
        yield* transport.notify("session/cancel", { sessionId: "session-1" }).pipe(Effect.flip),
        error,
      );
    }),
  );

  const exited = new AcpError.AcpProcessExitedError({ signal: "SIGABRT" });
  it.effect.each([
    {
      name: "a write fails",
      stdout: Sink.forEach(() => Effect.die("EPIPE")),
      expected: "AcpProcessExitedError",
    },
    {
      name: "the writer ends early",
      stdout: Sink.succeed(undefined),
      expected: "AcpProcessExitedError",
    },
    {
      name: "a read fails",
      stdin: Stream.fail(
        PlatformError.systemError({ _tag: "UnexpectedEof", module: "Stream", method: "read" }),
      ),
      expected: "AcpProcessExitedError",
    },
    {
      name: "stdout's transform fails with its own diagnosis",
      stdin: Stream.fail(new AcpError.AcpTransportError({ detail: "Sign in", cause: undefined })),
      expected: "AcpTransportError",
    },
    { name: "the reader dies", stdin: Stream.die("boom"), expected: "AcpTransportError" },
  ])("reports the right termination when $name after the child died", (testCase) =>
    Effect.gen(function* () {
      const { stdio } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<AcpError.AcpError>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio: {
          ...stdio,
          stdin: "stdin" in testCase ? testCase.stdin : stdio.stdin,
          stdout: () => ("stdout" in testCase ? testCase.stdout : Sink.drain),
        },
        terminationError: Effect.succeed(exited),
        serverRequestMethods: new Set(),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      yield* transport.notify("x/initialize", {}).pipe(Effect.exit);
      assert.equal((yield* Deferred.await(termination))._tag, testCase.expected);
    }),
  );

  it.effect(
    "settles termination and unblocks ensureActive when reader is interrupted during preferProcessExit",
    () =>
      Effect.gen(function* () {
        const { stdio } = yield* makeInMemoryStdio();
        const scope = yield* Scope.make();
        const classifyStarted = yield* Deferred.make<void>();
        const termination = yield* Deferred.make<AcpError.AcpError>();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio: {
            ...stdio,
            stdin: Stream.empty,
          },
          terminationError: Deferred.succeed(classifyStarted, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
          serverRequestMethods: new Set(),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        }).pipe(Effect.provideService(Scope.Scope, scope));

        yield* Deferred.await(classifyStarted);
        yield* Scope.close(scope, Exit.void);

        const error = yield* TestClock.withLive(
          Deferred.await(termination).pipe(Effect.timeout("500 millis")),
        );
        assert.instanceOf(error, AcpError.AcpInputStreamEndedError);
        assert.strictEqual(
          yield* TestClock.withLive(
            transport
              .request("x/after", {})
              .pipe(Effect.flip, Effect.orDie, Effect.timeout("500 millis")),
          ),
          error,
        );
        assert.strictEqual(
          yield* TestClock.withLive(
            transport
              .notify("session/cancel", { sessionId: "session-1" })
              .pipe(Effect.flip, Effect.timeout("500 millis")),
          ),
          error,
        );
      }),
  );

  it.effect(
    "settles termination and unblocks ensureActive when terminationError dies with a defect",
    () =>
      Effect.gen(function* () {
        const { stdio } = yield* makeInMemoryStdio();
        const termination = yield* Deferred.make<AcpError.AcpError>();
        const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
          stdio: {
            ...stdio,
            stdin: Stream.empty,
          },
          terminationError: Effect.die("exit status defect"),
          serverRequestMethods: new Set(),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        });

        const error = yield* TestClock.withLive(
          Deferred.await(termination).pipe(Effect.timeout("500 millis")),
        );
        assert.instanceOf(error, AcpError.AcpInputStreamEndedError);
        assert.strictEqual(
          yield* TestClock.withLive(
            transport
              .request("x/after", {})
              .pipe(Effect.flip, Effect.orDie, Effect.timeout("500 millis")),
          ),
          error,
        );
      }),
  );

  it.effect("removes pending extension request when interrupted during offerOutgoing", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const offerStarted = yield* Deferred.make<void>();
      const forwarded = yield* Deferred.make<unknown>();
      const transport = yield* AcpProtocol.makeAcpPatchedProtocol({
        stdio,
        serverRequestMethods: new Set(),
        logOutgoing: true,
        logger: (event) =>
          event.direction === "outgoing" && event.stage === "decoded"
            ? Deferred.succeed(offerStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });

      yield* transport.clientProtocol
        .run(0, (message) => Deferred.succeed(forwarded, message).pipe(Effect.asVoid))
        .pipe(Effect.forkScoped);

      const pending = yield* transport
        .request("x/test", { hello: "world" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(offerStarted);
      yield* Fiber.interrupt(pending);

      yield* Queue.offer(
        input,
        encoder.encode(
          `${encodeUnknownJsonString({
            jsonrpc: "2.0",
            id: 1,
            result: { ok: true },
          })}\n`,
        ),
      );

      const message = yield* TestClock.withLive(
        Deferred.await(forwarded).pipe(Effect.timeout("500 millis")),
      );
      expect(message).toMatchObject({
        _tag: "Exit",
        requestId: 1,
        exit: { _tag: "Success", value: { ok: true } },
      });
    }),
  );
});
