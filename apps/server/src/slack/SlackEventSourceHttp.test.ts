import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as SlackEventSourceHttp from "./SlackEventSourceHttp.ts";

const encoder = new TextEncoder();

const chunkedBody = (chunks: ReadonlyArray<string>, failAtEnd = false) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (failAtEnd) controller.error(new Error("connection reset"));
      else controller.close();
    },
  });

const fakeServer = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Response | "transport-error",
) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) => {
    requests.push(request);
    const response = respond(request);
    return response === "transport-error"
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "connection refused",
            }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return { requests, client };
};

const connect = (
  client: HttpClient.HttpClient,
  input: { streamUrl: string; lastEventId?: string | undefined },
) =>
  SlackEventSourceHttp.make.pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.flatMap((source) =>
      source
        .connect({
          streamUrl: input.streamUrl,
          ticket: Redacted.make("ticket-secret"),
          lastEventId: input.lastEventId,
        })
        .pipe(Stream.runCollect),
    ),
  );

describe("SlackEventSourceHttp", () => {
  it.effect("sends the ticket only as a Bearer header, with Last-Event-ID when known", () =>
    Effect.gen(function* () {
      const server = fakeServer(() => new Response(chunkedBody([])));
      yield* connect(server.client, {
        streamUrl: "https://stream.example.com/live",
        lastEventId: "42",
      });
      yield* connect(server.client, { streamUrl: "https://stream.example.com/live" });

      const [resumed, fresh] = server.requests;
      expect(resumed?.method).toBe("GET");
      expect(resumed?.url).toBe("https://stream.example.com/live");
      expect(resumed?.headers["authorization"]).toBe("Bearer ticket-secret");
      expect(resumed?.headers["accept"]).toBe("text/event-stream");
      expect(resumed?.headers["last-event-id"]).toBe("42");
      expect(fresh?.headers["authorization"]).toBe("Bearer ticket-secret");
      expect(fresh?.headers).not.toHaveProperty("last-event-id");
    }),
  );

  it.effect.each([
    "http://stream.example.com/live",
    "http://localhost.example.com/live",
    "http://127.0.0.1.example.com/live",
    "ws://localhost/live",
    "ftp://stream.example.com/live",
    "not a url",
  ])("refuses %s without sending a request", (streamUrl) =>
    Effect.gen(function* () {
      const server = fakeServer(() => new Response(chunkedBody([])));
      const error = yield* Effect.flip(connect(server.client, { streamUrl }));
      expect(error).toMatchObject({ _tag: "SlackError", reason: "failed" });
      expect(server.requests).toHaveLength(0);
    }),
  );

  it.effect.each([
    "http://localhost:4100/live",
    "http://127.0.0.1:4100/live",
    "http://127.8.9.10/live",
    "http://[::1]:4100/live",
  ])("allows plain http to the loopback host %s", (streamUrl) =>
    Effect.gen(function* () {
      const server = fakeServer(() => new Response(chunkedBody([])));
      yield* connect(server.client, { streamUrl });
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.headers["authorization"]).toBe("Bearer ticket-secret");
    }),
  );

  it.effect.each([
    [401, "unauthenticated"],
    [404, "not-found"],
    [403, "unavailable"],
    [500, "unavailable"],
    [302, "unavailable"],
  ] as const)("maps status %j", ([status, reason]) =>
    Effect.gen(function* () {
      const server = fakeServer(() => new Response("nope", { status }));
      const error = yield* Effect.flip(
        connect(server.client, { streamUrl: "https://stream.example.com/live" }),
      );
      expect(error).toMatchObject({ _tag: "SlackError", reason });
    }),
  );

  it.effect("maps a transport failure to unavailable", () =>
    Effect.gen(function* () {
      const server = fakeServer(() => "transport-error");
      const error = yield* Effect.flip(
        connect(server.client, { streamUrl: "https://stream.example.com/live" }),
      );
      expect(error).toMatchObject({ _tag: "SlackError", reason: "unavailable" });
    }),
  );

  it.effect("decodes a streamed body into frames and completes when the body ends", () =>
    Effect.gen(function* () {
      const server = fakeServer(
        () =>
          new Response(
            chunkedBody([
              "retry: 5000\n: hi\n",
              "event: snapshot\nid: 1\nda",
              "ta: {}\n\nid: 2\n\n",
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      );
      const frames = yield* connect(server.client, {
        streamUrl: "https://stream.example.com/live",
      });
      expect(frames).toEqual([
        { _tag: "Retry", millis: 5000 },
        { _tag: "Keepalive" },
        { _tag: "Event", event: "snapshot", data: "{}", id: "1" },
        { _tag: "Id", id: "2" },
      ]);
    }),
  );

  it.effect("fails unavailable when the body breaks mid-stream", () =>
    Effect.gen(function* () {
      const server = fakeServer(() => new Response(chunkedBody([": hi\n"], true)));
      const error = yield* Effect.flip(
        connect(server.client, { streamUrl: "https://stream.example.com/live" }),
      );
      expect(error).toMatchObject({ _tag: "SlackError", reason: "unavailable" });
    }),
  );

  it.effect("fails the stream with a sanitized error when a line never ends", () =>
    Effect.gen(function* () {
      const piece = "x".repeat(65_536);
      const server = fakeServer(() => new Response(chunkedBody(Array(17).fill(piece))));
      const error = yield* Effect.flip(
        connect(server.client, { streamUrl: "https://stream.example.com/live" }),
      );
      expect(error).toMatchObject({ _tag: "SlackError", reason: "unavailable" });
      expect(error.message).not.toContain("xxx");
    }),
  );
});
