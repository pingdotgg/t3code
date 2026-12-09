import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";

import * as CodexError from "./errors.ts";
import * as CodexProtocol from "./protocol.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";
const encodeUnknownJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const encoder = new TextEncoder();

const encodeJsonl = (value: unknown) => encoder.encode(`${encodeUnknownJsonString(value)}\n`);

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

it.layer(NodeServices.layer)("effect-codex-app-server protocol", (it) => {
  it.effect(
    "encodes requests without a jsonrpc field and routes inbound requests and notifications",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio });

        const notificationDeferred =
          yield* Deferred.make<ReadonlyArray<CodexProtocol.CodexAppServerIncomingNotification>>();
        const requestDeferred =
          yield* Deferred.make<ReadonlyArray<CodexProtocol.CodexAppServerIncomingRequest>>();

        yield* transport.incomingNotifications.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.flatMap((notifications) => Deferred.succeed(notificationDeferred, notifications)),
          Effect.forkScoped,
        );

        yield* transport.incomingRequests.pipe(
          Stream.take(1),
          Stream.runCollect,
          Effect.flatMap((requests) => Deferred.succeed(requestDeferred, requests)),
          Effect.forkScoped,
        );

        yield* transport.notify("initialized");
        assert.equal(yield* Queue.take(output), '{"method":"initialized"}\n');

        const initializeParams = {
          clientInfo: {
            name: "effect-codex-app-server-test",
            title: "Effect Codex App Server Test",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: null,
          },
        };

        const pendingInitialize = yield* transport
          .request("initialize", initializeParams)
          .pipe(Effect.forkScoped);
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 1,
          method: "initialize",
          params: initializeParams,
        });

        yield* Queue.offer(
          input,
          encodeJsonl({
            method: "item/agentMessage/delta",
            params: {
              delta: "Hello from the mock peer.",
              itemId: "item-1",
              threadId: "thread-1",
              turnId: "turn-1",
            },
          }),
        );
        yield* Queue.offer(
          input,
          encodeJsonl({
            id: 77,
            method: "item/tool/requestUserInput",
            params: {
              itemId: "item-approval-1",
              threadId: "thread-1",
              turnId: "turn-1",
              questions: [
                {
                  id: "approved",
                  header: "Approve",
                  question: "Continue?",
                },
              ],
            },
          }),
        );
        yield* Queue.offer(
          input,
          encodeJsonl({
            id: 1,
            result: {
              userAgent: "mock-codex-app-server",
              codexHome: "/tmp/codex-home",
              platformFamily: "unix",
              platformOs: "macos",
            },
          }),
        );

        assert.deepEqual(yield* Fiber.join(pendingInitialize), {
          userAgent: "mock-codex-app-server",
          codexHome: "/tmp/codex-home",
          platformFamily: "unix",
          platformOs: "macos",
        });
        assert.deepEqual(yield* Deferred.await(notificationDeferred), [
          {
            method: "item/agentMessage/delta",
            params: {
              delta: "Hello from the mock peer.",
              itemId: "item-1",
              threadId: "thread-1",
              turnId: "turn-1",
            },
          },
        ]);
        assert.deepEqual(yield* Deferred.await(requestDeferred), [
          {
            id: 77,
            method: "item/tool/requestUserInput",
            params: {
              itemId: "item-approval-1",
              threadId: "thread-1",
              turnId: "turn-1",
              questions: [
                {
                  id: "approved",
                  header: "Approve",
                  question: "Continue?",
                },
              ],
            },
          },
        ]);

        yield* transport.respond(77, {
          answers: {
            approved: {
              answers: ["yes"],
            },
          },
        });
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 77,
          result: {
            answers: {
              approved: {
                answers: ["yes"],
              },
            },
          },
        });

        yield* transport.respondError(
          78,
          CodexError.CodexAppServerRequestError.methodNotFound("x/test"),
        );
        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 78,
          error: {
            code: -32601,
            message: "Method not found: x/test",
          },
        });
      }),
  );

  it.effect.each([1, 1024])(
    "preserves JSONL framing and UTF-8 across %i-byte input chunks",
    (chunkSize) =>
      Effect.gen(function* () {
        const { stdio, input } = yield* makeInMemoryStdio();
        const notifications: Array<CodexProtocol.CodexAppServerIncomingNotification> = [];
        const rawLines: Array<unknown> = [];
        const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
        yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          logIncoming: true,
          logger: (event) =>
            Effect.sync(() => {
              if (event.stage === "raw") {
                rawLines.push(event.payload);
              }
            }),
          onNotification: (notification) =>
            Effect.sync(() => {
              notifications.push(notification);
            }),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        });

        const firstLine = '{"method":"x/first",\r"params":{"text":"hé🙂"}}';
        const secondLine = '{"method":"x/second","params":{"value":2}}';
        const finalLine = '{"method":"x/final","params":{"text":"最後"}}\r';
        const bytes = encoder.encode(`\n \t\r\n${firstLine}\r\n\n${secondLine}\n${finalLine}`);
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          yield* Queue.offer(input, bytes.subarray(offset, offset + chunkSize));
        }
        yield* Queue.end(input);

        assert.instanceOf(
          yield* Deferred.await(termination),
          CodexError.CodexAppServerInputStreamEndedError,
        );
        assert.deepEqual(notifications, [
          { method: "x/first", params: { text: "hé🙂" } },
          { method: "x/second", params: { value: 2 } },
          { method: "x/final", params: { text: "最後" } },
        ]);
        assert.deepEqual(rawLines, [firstLine, secondLine, finalLine]);
      }),
  );

  it.effect.each(["unfinished"])(
    "rejects an oversized %s message using UTF-8 bytes before logging or parsing",
    (framing) =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const notifications: Array<CodexProtocol.CodexAppServerIncomingNotification> = [];
        const logged: Array<unknown> = [];
        const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
        let reachedEnd = false;
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio: Stdio.make({
            ...stdio,
            stdin: stdio.stdin.pipe(
              Stream.concat(
                Stream.suspend(() => {
                  reachedEnd = true;
                  return Stream.empty;
                }),
              ),
            ),
          }),
          maxIncomingMessageBytes: 16,
          logIncoming: true,
          logger: (event) =>
            Effect.sync(() => {
              logged.push(event.payload);
            }),
          onNotification: (notification) =>
            Effect.sync(() => {
              notifications.push(notification);
            }),
          onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
        });
        const pending = yield* Effect.forEach(["thread/read", "thread/list"], (method) =>
          transport.request(method, {}).pipe(Effect.forkScoped),
        );
        yield* Effect.forEach(pending, () => Queue.take(output));

        // Two 16-byte lines must survive; the 17-byte line is only 15 UTF-16 code units.
        const firstLine = '{"method":"xé"}';
        const secondLine = '{"method":"x/a"}';
        const bytes = encoder.encode(
          `${firstLine}\n${secondLine}\n{"method":"éé"}${framing === "unfinished" ? "" : "\n"}`,
        );
        // Split a UTF-8 sequence on both sides of the byte limit.
        const firstSplit = bytes.indexOf(0xc3) + 1;
        yield* Queue.offer(input, bytes.subarray(0, firstSplit));
        if (framing === "unfinished") {
          const lastSplit = bytes.lastIndexOf(0xc3) + 1;
          yield* Queue.offer(input, bytes.subarray(firstSplit, lastSplit));
          yield* Queue.offer(input, bytes.subarray(lastSplit));
        } else {
          yield* Queue.offer(input, bytes.subarray(firstSplit));
        }
        yield* Queue.end(input);

        const error = yield* Deferred.await(termination);
        assert.instanceOf(error, CodexError.CodexAppServerTransportError);
        assert.equal(error.operation, "read-input-stream");
        assert.isFalse(reachedEnd, "Must reject the unfinished line before reading EOF");
        for (const response of pending) {
          const failure = yield* Fiber.join(response).pipe(
            Effect.match({
              onFailure: (error) => error,
              onSuccess: () => assert.fail("Expected the oversized message to fail the request"),
            }),
          );
          assert.strictEqual(failure, error);
        }
        assert.deepEqual(notifications, [{ method: "xé" }, { method: "x/a" }]);
        assert.deepEqual(logged, [firstLine, { method: "xé" }, secondLine, { method: "x/a" }]);
      }),
  );

  it.effect("keeps processing protocol messages while an approval is pending", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const approvalStarted = yield* Deferred.make<void>();
      const approvalDecision = yield* Deferred.make<{ readonly decision: string }>();
      const notificationReceived = yield* Deferred.make<void>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Deferred.succeed(approvalStarted, undefined).pipe(
            Effect.andThen(Deferred.await(approvalDecision)),
          ),
        onNotification: () => Deferred.succeed(notificationReceived, undefined).pipe(Effect.asVoid),
      });

      const pendingRequest = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        encoder.encode(
          `${[
            encodeUnknownJsonString({ id: 7, method: "item/tool/requestUserInput", params: {} }),
            encodeUnknownJsonString({ method: "item/agentMessage/delta", params: { delta: "ok" } }),
            encodeUnknownJsonString({ id: 1, result: { threadId: "thread-1" } }),
          ].join("\n")}\n`,
        ),
      );

      yield* Deferred.await(approvalStarted);
      yield* Deferred.await(notificationReceived);
      assert.deepEqual(yield* Fiber.join(pendingRequest), { threadId: "thread-1" });

      yield* Deferred.succeed(approvalDecision, { decision: "accept" });
      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 7,
        result: { decision: "accept" },
      });
    }),
  );

  it.effect.each([
    { outcome: "dies", method: "item/tool/requestUserInput", logged: "item/tool/requestUserInput" },
  ] as const)(
    "answers an incoming request whose handler $outcome, keeping its text out of logs",
    ({ method, logged: loggedMethod }) =>
      Effect.gen(function* () {
        const secret = "codex-handler-secret-sentinel";
        const defect = Object.assign(new Error(secret), { name: secret });
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const logged: Array<string> = [];
        yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          onRequest: () => Effect.die(defect),
        }).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message, fiber }) => {
                if (logLevel === "Error") {
                  logged.push(
                    String([message].flat()),
                    JSON.stringify(fiber.getRef(References.CurrentLogAnnotations)),
                  );
                }
              }),
            ]),
          ),
        );

        const request = encodeUnknownJsonString({ id: 1, method, params: {} });
        yield* Queue.offer(
          input,
          encoder.encode(`${request}
`),
        );

        assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
          id: 1,
          error: { code: -32603, message: "Internal error" },
        });
        assert.lengthOf(logged, 2);
        assert.notInclude(logged.join(), secret);
        assert.include(logged.join(), loggedMethod);
      }),
  );

  it.effect("releases a waiting request handler when Codex resolves its request", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: (request) =>
          request.id === 33 ? Effect.succeed({ decision: "accept" }) : Effect.never,
      });

      const messages = Array.from({ length: 32 }, (_, index) =>
        encodeUnknownJsonString({
          id: index + 1,
          method: "item/commandExecution/requestApproval",
          params: {},
        }),
      );
      for (let requestId = 1; requestId <= 32; requestId++) {
        messages.push(
          encodeUnknownJsonString({
            method: "serverRequest/resolved",
            params: { threadId: "thread-1", requestId },
          }),
        );
      }
      messages.push(
        encodeUnknownJsonString({
          id: 33,
          method: "item/commandExecution/requestApproval",
          params: {},
        }),
      );
      yield* Queue.offer(input, encoder.encode(`${messages.join("\n")}\n`));

      assert.deepEqual(yield* decodeJson(yield* Queue.take(output)), {
        id: 33,
        result: { decision: "accept" },
      });
    }),
  );

  it.effect("fails pending requests before interrupted handler cleanup completes", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const handlerStarted = yield* Deferred.make<void>();
      const finalizerStarted = yield* Deferred.make<void>();
      const releaseFinalizer = yield* Deferred.make<void>();
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onRequest: () =>
          Deferred.succeed(handlerStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.succeed(finalizerStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseFinalizer)),
              ),
            ),
          ),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(input, encodeJsonl({ id: 7, method: "x/approval" }));
      yield* Deferred.await(handlerStarted);
      yield* Queue.end(input);

      const failure = yield* Deferred.await(terminated);
      yield* Deferred.await(finalizerStarted);
      const pendingFailure = yield* Fiber.join(pending).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the pending request to fail"),
        }),
      );
      assert.strictEqual(pendingFailure, failure);

      yield* Deferred.succeed(releaseFinalizer, undefined);
    }),
  );

  it.effect("correlates response errors with the originating request", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({ stdio });

      const response = yield* transport.request("thread/start", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.offer(
        input,
        encodeJsonl({
          id: 1,
          error: {
            code: -32602,
            message: "Invalid params",
            data: { field: "cwd" },
          },
        }),
      );

      const error = yield* Fiber.join(response).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected Codex App Server request to fail"),
        }),
      );
      assert.instanceOf(error, CodexError.CodexAppServerRequestError);
      assert.deepInclude(error, {
        code: -32602,
        errorMessage: "Invalid params",
        method: "thread/start",
        requestId: "1",
        operation: "receive-response",
      });
    }),
  );

  it.effect("fails pending requests when input ends while the process is still running", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        terminationError: Effect.never,
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* Queue.end(input);
      yield* TestClock.adjust("249 millis");
      assert.isUndefined(pending.pollUnsafe());
      yield* TestClock.adjust("1 millis");

      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the pending request to fail"),
        }),
      );
      assert.instanceOf(failure, CodexError.CodexAppServerInputStreamEndedError);
    }),
  );

  it.effect("does not report normal scope shutdown as a transport failure", () =>
    Effect.gen(function* () {
      let terminations = 0;
      yield* Effect.gen(function* () {
        const { stdio, output } = yield* makeInMemoryStdio();
        const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
          stdio,
          onTermination: () =>
            Effect.sync(() => {
              terminations++;
            }),
        });
        yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
        yield* Queue.take(output);
      }).pipe(Effect.scoped);
      assert.equal(terminations, 0);
    }),
  );

  it.effect("fails pending requests when a write fails while input stays open", () =>
    Effect.gen(function* () {
      const { stdio: baseStdio } = yield* makeInMemoryStdio();
      const writeFailure = PlatformError.systemError({
        _tag: "Unknown",
        module: "Stdio",
        method: "stdout",
        cause: new Error("EPIPE"),
      });
      const terminated = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio: Stdio.make({
          args: baseStdio.args,
          stdin: baseStdio.stdin,
          stdout: () => Sink.forEach(() => Effect.fail(writeFailure)),
          stderr: baseStdio.stderr,
        }),
        onTermination: (error) => Deferred.succeed(terminated, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);

      const failure = yield* Deferred.await(terminated);
      assert.instanceOf(failure, CodexError.CodexAppServerTransportError);
      assert.equal(failure.operation, "write-output-stream");
      assert.strictEqual(failure.cause, writeFailure);
      for (const request of [Fiber.join(pending), transport.request("thread/read", {})]) {
        const requestFailure = yield* request.pipe(
          Effect.match({
            onFailure: (error) => error,
            onSuccess: () => assert.fail("Expected the broken transport to reject the request"),
          }),
        );
        assert.strictEqual(requestFailure, failure);
      }
    }),
  );

  it.effect("reports the process exit when a write fails because the process exited", () =>
    Effect.gen(function* () {
      const { stdio: baseStdio } = yield* makeInMemoryStdio();
      const exitError = new CodexError.CodexAppServerProcessExitedError({ code: 1, pid: 123 });
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio: Stdio.make({
          ...baseStdio,
          stdout: () =>
            Sink.forEach(() =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "Stdio",
                  method: "stdout",
                  cause: new Error("EPIPE"),
                }),
              ),
            ),
        }),
        terminationError: Effect.succeed(exitError),
      });

      const failure = yield* transport.request("initialize", {}).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: () => assert.fail("Expected the exited process to fail the request"),
        }),
      );
      assert.strictEqual(failure, exitError);
    }),
  );

  const secret = "stdout-secret-sentinel";

  const captureWarnings = (warnings: Array<string>) =>
    Logger.layer([
      Logger.make(({ logLevel, message, fiber }) => {
        if (logLevel === "Warn") {
          warnings.push(
            `${String([message].flat())} ${JSON.stringify(fiber.getRef(References.CurrentLogAnnotations))}`,
          );
        }
      }),
    ]);

  const offerText = (input: Queue.Queue<Uint8Array, Cause.Done<void>>, text: string) =>
    Queue.offer(input, encoder.encode(text));

  const fail = (message: string) => () => assert.fail(message);

  it.effect("skips isolated garbage lines and keeps serving every thread", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const warnings: Array<string> = [];
      const received = yield* Queue.unbounded<CodexProtocol.CodexAppServerIncomingNotification>();
      const terminations: Array<CodexError.CodexAppServerError> = [];
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onNotification: (notification) => Queue.offer(received, notification),
        onTermination: (error) => Effect.sync(() => void terminations.push(error)),
      }).pipe(Effect.provide(captureWarnings(warnings)));

      const first = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      const second = yield* transport.request("thread/list", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* Queue.take(output);

      yield* offerText(
        input,
        [
          `warning: ${secret} plugin loaded`,
          "42",
          "null",
          `{"unrelated":"${secret}"}`,
          `{"method":"x/truncated","params":{"token":"${secret}`,
          '{"id":1,"result":{"thread":"a"}}',
          '{"method":"x/progress","params":{"value":1}}',
          `not json ${secret}`,
          '{"id":2,"result":{"thread":"b"}}',
          "",
        ].join("\n"),
      );

      assert.deepEqual(yield* Fiber.join(first), { thread: "a" });
      assert.deepEqual(yield* Fiber.join(second), { thread: "b" });
      assert.deepEqual(yield* Queue.take(received), {
        method: "x/progress",
        params: { value: 1 },
      });
      assert.deepEqual(terminations, []);

      // Warnings are rate limited and never carry the offending line.
      assert.lengthOf(warnings, 1);
      assert.include(warnings[0], "Skipping malformed Codex App Server stdout line");
      assert.include(warnings[0], '"byteLength"');
      assert.notInclude(warnings.join(), secret);

      // The transport keeps working for new requests afterwards.
      const third = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);
      yield* offerText(input, '{"id":3,"result":"ok"}\n');
      assert.equal(yield* Fiber.join(third), "ok");
    }),
  );

  it.effect("logs each skipped line only once per rate-limit window", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const warnings: Array<string> = [];
      const received = yield* Queue.unbounded<CodexProtocol.CodexAppServerIncomingNotification>();
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        onNotification: (notification) => Queue.offer(received, notification),
      }).pipe(Effect.provide(captureWarnings(warnings)));

      yield* offerText(input, 'junk\njunk\njunk\n{"method":"x/a"}\n');
      yield* Queue.take(received);
      assert.lengthOf(warnings, 1);

      yield* TestClock.adjust("5 seconds");
      yield* offerText(input, 'junk\n{"method":"x/b"}\n');
      yield* Queue.take(received);
      assert.lengthOf(warnings, 2);
      assert.include(warnings[1], '"suppressedWarnings":2');
      assert.include(warnings[1], '"totalMalformedLines":4');
    }),
  );

  it.effect("terminates cleanly once consecutive malformed lines exceed the breaker", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        maxConsecutiveMalformedLines: 3,
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* offerText(input, `a ${secret}\nb\nc\n`);
      yield* TestClock.adjust("1 millis");
      assert.isFalse(yield* Deferred.isDone(termination));
      assert.isUndefined(pending.pollUnsafe());

      yield* offerText(input, "d\n");
      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, CodexError.CodexAppServerTransportError);
      assert.equal(error.operation, "read-input-stream");
      assert.include(String(error.cause), "more than 3 consecutive malformed lines");
      assert.notInclude(String(error.cause), secret);
      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({ onFailure: (e) => e, onSuccess: fail("Expected the request to fail") }),
      );
      assert.strictEqual(failure, error);
      const later = yield* transport
        .request("thread/read", {})
        .pipe(
          Effect.match({ onFailure: (e) => e, onSuccess: fail("Expected the request to fail") }),
        );
      assert.strictEqual(later, error);
    }),
  );

  it.effect("resets the breaker whenever a valid message arrives", () =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      const received = yield* Queue.unbounded<CodexProtocol.CodexAppServerIncomingNotification>();
      yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        maxConsecutiveMalformedLines: 3,
        onNotification: (notification) => Queue.offer(received, notification),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });

      // Blank lines neither count nor reset; valid messages reset.
      for (const label of ["one", "two", "three"]) {
        yield* offerText(input, `a\n\nb\n c \n{"method":"x/${label}"}\n`);
        assert.deepEqual(yield* Queue.take(received), { method: `x/${label}` });
      }
      assert.isFalse(yield* Deferred.isDone(termination));

      yield* offerText(input, "a\nb\nc\nd\n");
      assert.instanceOf(
        yield* Deferred.await(termination),
        CodexError.CodexAppServerTransportError,
      );
    }),
  );

  it.effect("keeps an oversized line fatal even among skippable garbage", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        maxIncomingMessageBytes: 32,
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* offerText(input, `short garbage\n${"x".repeat(33)}\n`);
      const error = yield* Deferred.await(termination);
      assert.instanceOf(error, CodexError.CodexAppServerTransportError);
      assert.equal(error.operation, "read-input-stream");
      assert.include(String(error.cause), "exceeded 32 bytes");
      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({ onFailure: (e) => e, onSuccess: fail("Expected the request to fail") }),
      );
      assert.strictEqual(failure, error);
    }),
  );

  it.effect("reports the process exit when it dies mid-line", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const exitError = new CodexError.CodexAppServerProcessExitedError({
        code: 137,
        pid: 321,
        stderr: "killed",
      });
      const received = yield* Queue.unbounded<CodexProtocol.CodexAppServerIncomingNotification>();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        terminationError: Effect.succeed(exitError),
        onNotification: (notification) => Queue.offer(received, notification),
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* offerText(input, `{"method":"x/before"}\n{"method":"x/cut","params":{"te`);
      yield* Queue.end(input);

      assert.strictEqual(yield* Deferred.await(termination), exitError);
      assert.deepEqual(yield* Queue.take(received), { method: "x/before" });
      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({ onFailure: (e) => e, onSuccess: fail("Expected the request to fail") }),
      );
      assert.strictEqual(failure, exitError);
    }),
  );

  it.effect("reports a clean input end, not a parse error, when stdout closes mid-line", () =>
    Effect.gen(function* () {
      const { stdio, input, output } = yield* makeInMemoryStdio();
      const termination = yield* Deferred.make<CodexError.CodexAppServerError>();
      const transport = yield* CodexProtocol.makeCodexAppServerPatchedProtocol({
        stdio,
        maxConsecutiveMalformedLines: 0,
        onTermination: (error) => Deferred.succeed(termination, error).pipe(Effect.asVoid),
      });
      const pending = yield* transport.request("thread/read", {}).pipe(Effect.forkScoped);
      yield* Queue.take(output);

      yield* offerText(input, '{"id":1,"resu');
      yield* Queue.end(input);

      assert.instanceOf(
        yield* Deferred.await(termination),
        CodexError.CodexAppServerInputStreamEndedError,
      );
      const failure = yield* Fiber.join(pending).pipe(
        Effect.match({ onFailure: (e) => e, onSuccess: fail("Expected the request to fail") }),
      );
      assert.instanceOf(failure, CodexError.CodexAppServerInputStreamEndedError);
    }),
  );
});
