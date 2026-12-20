import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SpeechStreamEvent, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts";
import type { SpeechService, SpeechStream } from "./SpeechService.ts";
import { runSpeechSocket } from "./stream.ts";
import type * as NetAddress from "effect/net/NetAddress";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(SpeechStreamEvent));

function client(url: string, wire: { audioEncoding?: "pcm16"; partialText?: boolean } = {}) {
  const socket = new WebSocket(url);
  socket.addEventListener("open", () =>
    socket.send(
      JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, ...wire }),
    ),
  );
  const events: SpeechStreamEvent[] = [];
  let waiter: ReturnType<typeof Promise.withResolvers<SpeechStreamEvent>> | undefined;
  socket.addEventListener("message", ({ data }) => {
    const event = decodeEvent(data);
    if (waiter) {
      waiter.resolve(event);
      waiter = undefined;
    } else events.push(event);
  });
  socket.addEventListener("error", () => waiter?.reject(new Error("Speech socket failed.")));
  socket.addEventListener("close", () => waiter?.reject(new Error("Speech socket closed.")));
  return {
    socket,
    next: () => {
      const event = events.shift();
      if (event) return Promise.resolve(event);
      waiter = Promise.withResolvers<SpeechStreamEvent>();
      return waiter.promise;
    },
  };
}

const withServer = Effect.fn("test.speech.withServer")(function* (
  startStream: SpeechService["Service"]["startStream"],
  run: (url: string) => Promise<void>,
) {
  const routes = HttpRouter.add(
    "GET",
    "/ws/voice",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const socket = yield* request.upgrade;
      yield* runSpeechSocket(socket, { startStream }).pipe(Effect.scoped);
      return HttpServerResponse.empty();
    }),
  );
  yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
  const server = yield* HttpServer.HttpServer;
  const address = server.address as NetAddress.InetAddress;
  const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
  const url = `ws://${host}:${address.port}/ws/voice`;
  yield* Effect.promise(() => run(url));
});

it.live.each([
  { client: "older", sent: {}, expected: { audioEncoding: "float32", partialText: true } },
  {
    client: "PCM16",
    sent: { audioEncoding: "pcm16", partialText: false },
    expected: { audioEncoding: "pcm16", partialText: false },
  },
] as const)("passes an $client client's audio choices to the stream", ({ sent, expected }) => {
  const stream: SpeechStream = { feed: () => Effect.never, finish: Effect.never };
  let wire: unknown;
  return withServer(
    (_options, choices) =>
      Effect.sync(() => {
        wire = choices;
        return stream;
      }),
    async (url) => {
      const connection = client(url, sent);
      try {
        expect(await connection.next()).toEqual({ type: "ready" });
        expect(wire).toEqual(expected);
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

it.live("acknowledges binary audio and returns the finalized transcript over a real socket", () => {
  const closed = Promise.withResolvers<void>();
  const received: number[] = [];
  const stream: SpeechStream = {
    feed: (bytes) =>
      Effect.sync(() => {
        received.push(
          new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(0, true),
        );
        return { revision: received.length, text: { committed: "hello ", tentative: "world" } };
      }),
    finish: Effect.sync(() => {
      expect(received).toEqual([0.25, 0.5]);
      return "hello world";
    }),
  };
  return withServer(
    () => Effect.acquireRelease(Effect.succeed(stream), () => Effect.sync(() => closed.resolve())),
    async (url) => {
      const connection = client(url);
      try {
        expect(await connection.next()).toEqual({ type: "ready" });
        for (const value of [0.25, 0.5]) {
          connection.socket.send(new Float32Array([value]));
          expect(await connection.next()).toMatchObject({
            type: "update",
            text: { tentative: "world" },
          });
        }
        connection.socket.send(JSON.stringify({ type: "finish" }));
        expect(await connection.next()).toEqual({ type: "finished", text: "hello world" });
        await closed.promise;
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

it.live("releases in-flight inference after disconnect", () => {
  const feeding = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const stream: SpeechStream = {
    feed: () => Effect.sync(() => feeding.resolve()).pipe(Effect.andThen(Effect.never)),
    finish: Effect.succeed("unexpected"),
  };
  return withServer(
    () => Effect.acquireRelease(Effect.succeed(stream), () => Effect.sync(() => closed.resolve())),
    async (url) => {
      const connection = client(url);
      try {
        await connection.next();
        connection.socket.send(new Float32Array([0.25]));
        await feeding.promise;
        connection.socket.close();
        await closed.promise;
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

it.live("processes pipelined audio before the finish command", () => {
  const firstFeed = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const received: number[] = [];
  const stream: SpeechStream = {
    feed: (bytes) =>
      Effect.promise(async () => {
        const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat32(
          0,
          true,
        );
        received.push(value);
        if (received.length === 1) {
          firstFeed.resolve();
          await releaseFirst.promise;
        }
        return { revision: received.length, text: null };
      }),
    finish: Effect.sync(() => {
      expect(received).toEqual([0.25, 0.5]);
      return "done";
    }),
  };
  return withServer(
    () => Effect.succeed(stream),
    async (url) => {
      const connection = client(url);
      try {
        expect(await connection.next()).toEqual({ type: "ready" });
        connection.socket.send(new Float32Array([0.25]));
        await firstFeed.promise;
        connection.socket.send(new Float32Array([0.5]));
        connection.socket.send(JSON.stringify({ type: "finish" }));
        releaseFirst.resolve();
        expect(await connection.next()).toMatchObject({ type: "update", revision: 1 });
        expect(await connection.next()).toMatchObject({ type: "update", revision: 2 });
        expect(await connection.next()).toEqual({ type: "finished", text: "done" });
      } finally {
        connection.socket.close();
      }
    },
  ).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
});

function scriptedSocket(
  frames: readonly Effect.Effect<readonly [string | Uint8Array]>[],
  sent?: string[],
) {
  let pulls = 0;
  return Socket.make({
    reader: Effect.succeed({
      pull: Effect.suspend(() => frames[pulls++] ?? Effect.never),
      upgrade: () => Effect.void,
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          if (sent && typeof chunk === "string") sent.push(chunk);
        }),
      writeAll: () => Effect.void,
    }),
  });
}

it.effect("releases the stream when a started client goes silent", () =>
  Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    const socket = scriptedSocket([
      Effect.succeed([
        JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS }),
      ]),
    ]);
    const stream: SpeechStream = { feed: () => Effect.never, finish: Effect.never };
    yield* runSpeechSocket(socket, {
      startStream: () =>
        Effect.acquireRelease(Effect.succeed(stream), () => Deferred.succeed(released, undefined)),
    }).pipe(Effect.scoped, Effect.forkChild);

    yield* TestClock.adjust("1 minute");
    expect(yield* Deferred.isDone(released)).toBe(true);
  }),
);

it.effect("releases the stream when the engine never answers a frame", () =>
  Effect.gen(function* () {
    const released = yield* Deferred.make<void>();
    const socket = scriptedSocket([
      Effect.succeed([
        JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS }),
      ]),
      Effect.succeed([new Uint8Array(new Float32Array([0.25]).buffer)]),
    ]);
    const stream: SpeechStream = { feed: () => Effect.never, finish: Effect.never };
    yield* runSpeechSocket(socket, {
      startStream: () =>
        Effect.acquireRelease(Effect.succeed(stream), () => Deferred.succeed(released, undefined)),
    }).pipe(Effect.scoped, Effect.forkChild);

    yield* TestClock.adjust("1 minute");
    expect(yield* Deferred.isDone(released)).toBe(false);
    yield* TestClock.adjust("2 minutes");
    expect(yield* Deferred.isDone(released)).toBe(true);
  }),
);

it.effect(
  "keeps cold loads past two minutes, expires at five, and enforces post-ready stalls",
  () =>
    Effect.gen(function* () {
      const start = (gate?: Deferred.Deferred<void>, audio?: Deferred.Deferred<Uint8Array>) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const ended = yield* Deferred.make<void>();
          const sent: string[] = [];
          const socket = scriptedSocket(
            [
              Effect.succeed([
                JSON.stringify({ type: "start", options: DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS }),
              ]),
              ...(audio ? [Effect.map(Deferred.await(audio), (frame) => [frame] as const)] : []),
            ],
            sent,
          );
          const stream: SpeechStream = { feed: () => Effect.never, finish: Effect.never };
          yield* runSpeechSocket(socket, {
            startStream: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(gate ? Deferred.await(gate) : Effect.never),
                Effect.andThen(
                  Effect.acquireRelease(Effect.succeed(stream), () =>
                    Deferred.succeed(ended, undefined),
                  ),
                ),
                Effect.onInterrupt(() => Deferred.succeed(ended, undefined)),
              ),
          }).pipe(Effect.scoped, Effect.forkChild);
          yield* Deferred.await(started);
          return { ended, sent };
        });

      const gate = yield* Deferred.make<void>();
      const audio = yield* Deferred.make<Uint8Array>();
      const cold = yield* start(gate, audio);
      yield* TestClock.adjust("135 seconds");
      expect(yield* Deferred.isDone(cold.ended)).toBe(false);
      yield* Deferred.succeed(gate, undefined);
      yield* TestClock.adjust("0 millis");
      expect(cold.sent.map((raw) => decodeEvent(raw))).toContainEqual({ type: "ready" });
      yield* Deferred.succeed(audio, new Uint8Array(new Float32Array([0.25]).buffer));
      yield* TestClock.adjust("105 seconds");
      expect(yield* Deferred.isDone(cold.ended)).toBe(false);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Deferred.isDone(cold.ended)).toBe(true);

      const hung = yield* start();
      yield* TestClock.adjust("285 seconds");
      expect(yield* Deferred.isDone(hung.ended)).toBe(false);
      yield* TestClock.adjust("15 seconds");
      expect(yield* Deferred.isDone(hung.ended)).toBe(true);
    }),
);
