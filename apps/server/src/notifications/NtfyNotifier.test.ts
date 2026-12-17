import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as NtfyNotifier from "./NtfyNotifier.ts";

const run = <A, E>(
  settings: { ntfyServerUrl?: string; ntfyTopic?: string },
  respond: (request: HttpClientRequest.HttpClientRequest) => Response | "unreachable",
  program: (
    requests: Array<HttpClientRequest.HttpClientRequest>,
    warnings: Array<string>,
    redirects: Array<string | undefined>,
  ) => Effect.Effect<A, E, NtfyNotifier.NtfyNotifier>,
) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const redirects: Array<string | undefined> = [];
  const warnings: Array<string> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, _url, _signal, fiber) => {
      requests.push(request);
      redirects.push(Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect);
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
    if (logLevel === "Warn") warnings.push(JSON.stringify(message));
  });
  return program(requests, warnings, redirects).pipe(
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

const keyed = (dedupeKey: string) => ({ ...message, dedupeKey });

it.effect("drops a repeated dedupe key within 60 seconds and allows it again after", () =>
  run(
    { ntfyTopic: "t" },
    () => new Response("ok"),
    (requests) =>
      Effect.gen(function* () {
        const notifier = yield* NtfyNotifier.NtfyNotifier;
        assert.strictEqual(yield* notifier.notify(keyed("a")), true);
        assert.strictEqual(yield* notifier.notify(keyed("a")), false);
        assert.strictEqual(yield* notifier.notify(keyed("b")), true);
        assert.strictEqual(requests.length, 2);
        yield* TestClock.adjust("61 seconds");
        assert.strictEqual(yield* notifier.notify(keyed("a")), true);
        assert.strictEqual(requests.length, 3);
      }),
  ),
);

it.effect("a push without a dedupe key is never dropped", () =>
  run(
    { ntfyTopic: "t" },
    () => new Response("ok"),
    (requests) =>
      Effect.gen(function* () {
        const notifier = yield* NtfyNotifier.NtfyNotifier;
        yield* notifier.notify(message);
        yield* notifier.notify(message);
        assert.strictEqual(requests.length, 2);
      }),
  ),
);

it.effect("after a failed push, keyed pushes pause for 60 seconds but a test push still goes", () =>
  run(
    { ntfyTopic: "t" },
    () => "unreachable",
    (requests, warnings) =>
      Effect.gen(function* () {
        const notifier = yield* NtfyNotifier.NtfyNotifier;
        assert.strictEqual(yield* notifier.notify(keyed("a")), false);
        assert.strictEqual(yield* notifier.notify(keyed("b")), false);
        assert.strictEqual(requests.length, 1);
        assert.strictEqual(yield* notifier.notify(message), false);
        assert.strictEqual(requests.length, 2);
        yield* TestClock.adjust("61 seconds");
        assert.strictEqual(yield* notifier.notify(keyed("c")), false);
        assert.strictEqual(requests.length, 3);
        assert.strictEqual(warnings.length, 3);
      }),
  ),
);

it.effect("rejects servers that are not https or loopback http, with one warning", () =>
  Effect.forEach(
    [
      "http://169.254.169.254",
      "http://ntfy.example.test",
      "ntfy.sh",
      "ftp://ntfy.example.test",
      "https://user:pass@ntfy.example.test",
    ],
    (ntfyServerUrl) =>
      run(
        { ntfyServerUrl, ntfyTopic: "secret-topic" },
        () => new Response("ok"),
        (requests, warnings) =>
          Effect.gen(function* () {
            const sent = yield* (yield* NtfyNotifier.NtfyNotifier).notify(message);
            assert.strictEqual(sent, false, ntfyServerUrl);
            assert.strictEqual(requests.length, 0, ntfyServerUrl);
            assert.strictEqual(warnings.length, 1, ntfyServerUrl);
            assert.notInclude(warnings[0]!, "secret-topic");
            assert.notInclude(warnings[0]!, "169.254");
          }),
      ),
  ),
);

it.effect("allows plain http to a loopback server", () =>
  run(
    { ntfyServerUrl: "http://localhost:8080", ntfyTopic: "t" },
    () => new Response("ok"),
    (requests) =>
      Effect.gen(function* () {
        const sent = yield* (yield* NtfyNotifier.NtfyNotifier).notify(message);
        assert.strictEqual(sent, true);
        assert.strictEqual(requests[0]!.url, "http://localhost:8080/t");
      }),
  ),
);

it.effect("logs only the failure tag, and drops a Click that is not an http(s) URL", () =>
  run(
    { ntfyServerUrl: "https://ntfy.example.test", ntfyTopic: "secret-topic" },
    () => "unreachable",
    (requests, warnings) =>
      Effect.gen(function* () {
        const notifier = yield* NtfyNotifier.NtfyNotifier;
        yield* notifier.notify({ ...message, threadUrl: "javascript:alert(1)" });
        assert.strictEqual(requests[0]!.headers.click, undefined);
        assert.include(warnings[0]!, "HttpClientError");
        assert.notInclude(warnings[0]!, "secret-topic");
        assert.notInclude(warnings[0]!, "ntfy.example.test");
      }),
  ),
);

it.effect("never follows redirects", () =>
  run(
    { ntfyTopic: "t" },
    () => new Response("ok"),
    (_requests, _warnings, redirects) =>
      Effect.gen(function* () {
        yield* (yield* NtfyNotifier.NtfyNotifier).notify(message);
        assert.deepStrictEqual(redirects, ["manual"]);
      }),
  ),
);
