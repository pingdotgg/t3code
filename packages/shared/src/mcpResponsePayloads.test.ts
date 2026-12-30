import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { readJsonRpcErrorResponse, responsePayloads } from "./mcpResponsePayloads.ts";

it.effect("reads SSE line endings across byte-chunk boundaries without splitting CRLF", () =>
  Effect.gen(function* () {
    for (const separator of [
      "\n\n",
      "\r\r",
      "\r\n\r\n",
      "\r\n\n",
      "\n\r",
      "\n\r\n",
      "\r\r\n",
      "\r\n\r",
    ]) {
      for (const dataLineSeparator of ["\n", "\r", "\r\n"]) {
        const bytes = new TextEncoder().encode(
          `: keep-alive${separator}data: {"id":1,${dataLineSeparator}data: "result":{"text":"café😀"}}${separator}` +
            `event: ping${dataLineSeparator}data: keepalive${separator}` +
            `event: ping${dataLineSeparator}event${dataLineSeparator}data: {"id":5}${separator}` +
            `event:message${dataLineSeparator}data: {"id":2,"result":{}}\n\ndata: {"id":3}`,
        );
        for (let cut = 0; cut <= bytes.length; cut += 1) {
          const response = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.subarray(0, cut));
                controller.enqueue(bytes.subarray(cut));
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
          const payloads = yield* Stream.runCollect(
            responsePayloads(response, (cause) => ({
              _tag: "ResponsePayloadError" as const,
              cause,
              separator,
              dataLineSeparator,
              cut,
            })),
          );
          expect(
            Array.from(payloads),
            JSON.stringify({ separator, dataLineSeparator, cut }),
          ).toEqual([{ id: 1, result: { text: "café😀" } }, { id: 5 }, { id: 2, result: {} }]);
        }
      }
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`data: {"id":4}${separator}`));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
      const payloads = yield* Stream.runCollect(
        responsePayloads(response, (cause) => ({
          _tag: "ResponsePayloadError" as const,
          cause,
          separator,
        })).pipe(Stream.take(1)),
      );
      expect(Array.from(payloads)).toEqual([{ id: 4 }]);
    }
  }),
);

it.effect("reads a multi-megabyte SSE event delivered in small chunks", () =>
  Effect.gen(function* () {
    const text = "x".repeat(8 * 1024 * 1024);
    const bytes = new TextEncoder().encode(
      `data: ${JSON.stringify({ id: 1, result: { text } })}\n\n`,
    );
    let offset = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === bytes.length) return controller.close();
          controller.enqueue(bytes.subarray(offset, offset + 256));
          offset = Math.min(offset + 256, bytes.length);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const payloads = yield* Stream.runCollect(
      responsePayloads(response, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
    );
    expect(Array.from(payloads)).toEqual([{ id: 1, result: { text } }]);
  }),
);

it.effect("picks the SSE reader from the media type alone, whatever its case", () =>
  Effect.gen(function* () {
    const response = new Response('data: {"id":1}\n\n', {
      headers: { "content-type": "Text/Event-Stream; charset=utf-8" },
    });
    const payloads = yield* Stream.runCollect(
      responsePayloads(response, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
    );
    expect(Array.from(payloads)).toEqual([{ id: 1 }]);

    const json = new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
      headers: {
        "content-type": 'application/json; profile="https://example.com/Text/Event-Stream"',
      },
    });
    const jsonPayloads = yield* Stream.runCollect(
      responsePayloads(json, (cause) => ({ _tag: "ResponsePayloadError" as const, cause })),
    );
    expect(Array.from(jsonPayloads)).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  }),
);

it.effect.each(["text/event-stream", "application/json"])(
  "releases a stalled %s response body when its consumer is interrupted",
  (contentType) =>
    Effect.gen(function* () {
      const reading = Promise.withResolvers<void>();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>(
        {
          start(value) {
            controller = value;
          },
          pull() {
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      const response = new Response(body, { headers: { "content-type": contentType } });
      const consumer = yield* Stream.runDrain(responsePayloads(response, String)).pipe(
        Effect.forkChild,
      );
      yield* Effect.promise(() => reading.promise);
      yield* Fiber.interrupt(consumer);
      try {
        expect(
          () => controller.enqueue(new TextEncoder().encode("late response bytes")),
          "interrupted MCP response must stop accepting body bytes",
        ).toThrow(TypeError);
        expect(body.locked, "interrupted MCP response must release its body").toBe(false);
      } finally {
        if (body.locked) controller.close();
      }
    }),
);

it.effect("reads valid JSON-RPC error envelopes and rejects non-JSON-RPC error bodies", () =>
  Effect.gen(function* () {
    const valid = new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        error: { code: -32602, message: "Tool 'x' not found", data: { detail: true } },
      }),
      { status: 400, headers: { "content-type": "Application/JSON; charset=utf-8" } },
    );
    expect(yield* readJsonRpcErrorResponse(valid)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32602, message: "Tool 'x' not found", data: { detail: true } },
    });

    const nonJsonRpc = new Response(
      JSON.stringify({ error: "invalid_mcp_credential", message: "auth required" }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
    expect(yield* readJsonRpcErrorResponse(nonJsonRpc)).toBeNull();

    const plainText = new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "bad" } }),
      { status: 400, headers: { "content-type": "text/plain" } },
    );
    expect(yield* readJsonRpcErrorResponse(plainText)).toBeNull();

    const malformed = new Response("{not-json", {
      status: 500,
      headers: { "content-type": "application/json" },
    });
    expect(yield* readJsonRpcErrorResponse(malformed)).toBeNull();

    const hasResult = new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {},
        error: { code: -32600, message: "both" },
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
    expect(yield* readJsonRpcErrorResponse(hasResult)).toBeNull();
  }),
);

it.effect("cancels and unlocks a stalled JSON error body on timeout or interruption", () =>
  Effect.gen(function* () {
    const makeStalledResponse = () => {
      const reading = Promise.withResolvers<void>();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>(
        {
          start(value) {
            controller = value;
          },
          pull() {
            reading.resolve();
          },
        },
        { highWaterMark: 0 },
      );
      const response = new Response(body, {
        status: 500,
        headers: { "content-type": "application/json" },
      });
      return { body, controller, reading, response };
    };

    const timedOut = makeStalledResponse();
    const timedOutFiber = yield* readJsonRpcErrorResponse(timedOut.response).pipe(Effect.forkChild);
    yield* Effect.promise(() => timedOut.reading.promise);
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(timedOutFiber)).toBeNull();
    try {
      expect(() => timedOut.controller.enqueue(new TextEncoder().encode("{}"))).toThrow(TypeError);
      expect(timedOut.body.locked).toBe(false);
    } finally {
      if (timedOut.body.locked) timedOut.controller.close();
    }

    const interrupted = makeStalledResponse();
    const interruptedFiber = yield* readJsonRpcErrorResponse(interrupted.response).pipe(
      Effect.forkChild,
    );
    yield* Effect.promise(() => interrupted.reading.promise);
    yield* Fiber.interrupt(interruptedFiber);
    try {
      expect(() => interrupted.controller.enqueue(new TextEncoder().encode("{}"))).toThrow(
        TypeError,
      );
      expect(interrupted.body.locked).toBe(false);
    } finally {
      if (interrupted.body.locked) interrupted.controller.close();
    }
  }),
);
