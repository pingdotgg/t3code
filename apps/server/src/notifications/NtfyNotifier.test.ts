import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as NtfyNotifier from "./NtfyNotifier.ts";

const run = <A, E>(
  settings: { ntfyServerUrl?: string; ntfyTopic?: string },
  respond: (request: HttpClientRequest.HttpClientRequest) => Response | "unreachable",
  program: (
    requests: Array<HttpClientRequest.HttpClientRequest>,
    warnings: Array<string>,
  ) => Effect.Effect<A, E, NtfyNotifier.NtfyNotifier>,
) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const warnings: Array<string> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      requests.push(request);
      const result = respond(request);
      return result === "unreachable"
        ? Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, cause: new Error("down") }),
            }),
          )
        : Effect.succeed(HttpClientResponse.fromWeb(request, result));
    }),
  );
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(message));
  });
  return program(requests, warnings).pipe(
    Effect.provide(
      NtfyNotifier.layer.pipe(
        Layer.provide(Layer.mergeAll(http, ServerSettings.layerTest(settings))),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
};

const message = { title: "Biscuit: Fix login finished", body: "Biscuit: Fix login finished" };

it.effect("sends nothing when the topic is empty", () =>
  run(
    { ntfyTopic: "" },
    () => new Response("ok"),
    (requests) =>
      Effect.gen(function* () {
        const sent = yield* (yield* NtfyNotifier.NtfyNotifier).notify(message);
        assert.strictEqual(sent, false);
        assert.strictEqual(requests.length, 0);
      }),
  ),
);

it.effect("posts the body to the topic with title, tag and click headers", () =>
  run(
    { ntfyServerUrl: "https://ntfy.example.test/", ntfyTopic: "my topic" },
    () => new Response("ok"),
    (requests) =>
      Effect.gen(function* () {
        const notifier = yield* NtfyNotifier.NtfyNotifier;
        const sent = yield* notifier.notify({
          ...message,
          title: "Done · café",
          threadUrl: "https://app.example/t/1",
        });
        assert.strictEqual(sent, true);
        assert.strictEqual(requests.length, 1);
        const [request] = requests;
        assert.strictEqual(request!.method, "POST");
        assert.strictEqual(request!.url, "https://ntfy.example.test/my%20topic");
        assert.strictEqual(request!.headers.tags, "sonder");
        assert.strictEqual(request!.headers.click, "https://app.example/t/1");
        assert.strictEqual(
          request!.headers.title,
          `=?UTF-8?B?${Buffer.from("Done · café").toString("base64")}?=`,
        );
      }),
  ),
);

it.effect("an unreachable server resolves false with one warning and no retry", () =>
  run(
    { ntfyTopic: "t" },
    () => "unreachable",
    (requests, warnings) =>
      Effect.gen(function* () {
        const sent = yield* (yield* NtfyNotifier.NtfyNotifier).notify(message);
        assert.strictEqual(sent, false);
        assert.strictEqual(requests.length, 1);
        assert.strictEqual(warnings.length, 1);
      }),
  ),
);

it.effect("a rejected push resolves false with one warning", () =>
  run(
    { ntfyTopic: "t" },
    () => new Response("no", { status: 403 }),
    (requests, warnings) =>
      Effect.gen(function* () {
        const sent = yield* (yield* NtfyNotifier.NtfyNotifier).notify(message);
        assert.strictEqual(sent, false);
        assert.strictEqual(requests.length, 1);
        assert.strictEqual(warnings.length, 1);
      }),
  ),
);
