import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ObservabilitySettings } from "@t3tools/contracts";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as NetAddress from "effect/net/NetAddress";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { describe } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OtlpEndpointCheck from "./OtlpEndpointCheck.ts";

interface PostedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

const checkWith = (
  status: number | null,
  overrides: Partial<ServerConfig.ServerConfig["Service"]> = {},
  httpClientLayer?: Layer.Layer<HttpClient.HttpClient>,
  saved: Partial<ObservabilitySettings> = {},
) => {
  const requests: Array<PostedRequest> = [];
  const httpClient = HttpClient.make((request, _url, signal) => {
    requests.push({
      url: request.url,
      headers: request.headers,
      body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
      signal,
    });
    return status === null
      ? Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        )
      : Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })));
  });
  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return ServerConfig.make({ ...config, ...overrides });
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-otlp-check-" })));
  const layer = OtlpEndpointCheck.layer.pipe(
    Layer.provide(httpClientLayer ?? Layer.succeed(HttpClient.HttpClient, httpClient)),
    Layer.provide(configLayer),
    Layer.provide(ServerSettings.layerTest({ observability: saved })),
    Layer.provide(NodeServices.layer),
  );
  return { requests, layer };
};

const check = (input: Parameters<OtlpEndpointCheck.OtlpEndpointCheck["Service"]["check"]>[0]) =>
  Effect.gen(function* () {
    const service = yield* OtlpEndpointCheck.OtlpEndpointCheck;
    return yield* service.check(input);
  });

describe("OtlpEndpointCheck", () => {
  it.effect("keeps T3 credentials paired with each running signal endpoint", () => {
    const signalExport = { ...DEFAULT_SIGNAL_EXPORT, headers: { "x-api-key": "secret" } };
    const { requests, layer } = checkWith(200, {
      otlpTracesUrl: "https://collector.example.com/v1/traces",
      otlpMetricsUrl: "https://collector.example.com/v1/metrics",
      otlpLogsUrl: "https://collector.example.com/v1/logs",
      otlpTracesExport: signalExport,
      otlpMetricsExport: signalExport,
      otlpLogsExport: signalExport,
      otelEnvironment: OtelEnvironment.none,
    });
    return Effect.gen(function* () {
      for (const signal of ["traces", "metrics", "logs"] as const) {
        const runningUrl = `https://collector.example.com/v1/${signal}`;
        yield* check({ signal, url: runningUrl });
        yield* check({ signal, url: "https://elsewhere.example.com/collect" });
        yield* check({ signal, url: `${runningUrl}/other` });
        yield* check({ signal, url: `${runningUrl}?tenant=other` });
      }

      assert.lengthOf(requests, 12);
      requests.forEach((request, index) => {
        if (index % 4 === 0) assert.strictEqual(request.headers["x-api-key"], "secret");
        else assert.isUndefined(request.headers["x-api-key"]);
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("checks the saved endpoint when it shares the running endpoint's redacted form", () => {
    const runningUrl = "https://collector.example.com/v1/logs?api_key=running-secret";
    const savedUrl = "https://collector.example.com/v1/logs?api_key=saved-secret";
    const redactedUrl = "https://collector.example.com/v1/logs?api_key=REDACTED";
    const { requests, layer } = checkWith(
      200,
      {
        otlpLogsUrl: runningUrl,
        otlpLogsExport: { ...DEFAULT_SIGNAL_EXPORT, headers: { authorization: "Bearer t3" } },
        otelEnvironment: OtelEnvironment.none,
      },
      undefined,
      { otlpLogsUrl: savedUrl },
    );
    return Effect.gen(function* () {
      yield* check({ signal: "logs", url: redactedUrl });
      assert.strictEqual(requests[0]?.url, savedUrl);
      assert.isUndefined(requests[0]?.headers.authorization);

      yield* check({ signal: "logs", url: runningUrl });
      assert.strictEqual(requests[1]?.url, runningUrl);
      assert.strictEqual(requests[1]?.headers.authorization, "Bearer t3");
    }).pipe(Effect.provide(layer));
  });

  it.effect("checks the running endpoint when an override shares the saved redacted form", () => {
    const envRunning = "https://collector.example.com/v1/logs?api_key=running-secret";
    const envSaved = "https://collector.example.com/v1/logs?api_key=saved-secret";
    const bootstrapRunning = "https://user:bootstrap-secret@collector.example.com/v1/traces";
    const bootstrapSaved = "https://user:saved-secret@collector.example.com/v1/traces";
    const settingsRunning = "https://collector.example.com/v1/metrics?api_key=running-secret";
    const settingsSaved = "https://collector.example.com/v1/metrics?api_key=saved-secret";
    const signalExport = { ...DEFAULT_SIGNAL_EXPORT, headers: { authorization: "Bearer t3" } };
    const { requests, layer } = checkWith(
      200,
      {
        otlpLogsUrl: envRunning,
        otlpLogsSource: "environment",
        otlpLogsExport: signalExport,
        otlpTracesUrl: bootstrapRunning,
        otlpTracesSource: "bootstrap",
        otlpTracesExport: signalExport,
        otlpMetricsUrl: settingsRunning,
        otlpMetricsSource: "settings",
        otlpMetricsExport: signalExport,
        otelEnvironment: OtelEnvironment.none,
      },
      undefined,
      { otlpLogsUrl: envSaved, otlpTracesUrl: bootstrapSaved, otlpMetricsUrl: settingsSaved },
    );
    return Effect.gen(function* () {
      yield* check({
        signal: "logs",
        url: "https://collector.example.com/v1/logs?api_key=REDACTED",
      });
      yield* check({
        signal: "traces",
        url: "https://REDACTED:REDACTED@collector.example.com/v1/traces",
      });
      yield* check({
        signal: "metrics",
        url: "https://collector.example.com/v1/metrics?api_key=REDACTED",
      });
      yield* check({
        signal: "logs",
        url: "https://elsewhere.example.com/v1/logs",
      });

      assert.strictEqual(requests[0]?.url, envRunning);
      assert.strictEqual(requests[0]?.headers.authorization, "Bearer t3");
      assert.strictEqual(requests[1]?.url, bootstrapRunning);
      assert.strictEqual(requests[1]?.headers.authorization, "Bearer t3");
      assert.strictEqual(requests[2]?.url, settingsSaved);
      assert.isUndefined(requests[2]?.headers.authorization);
      assert.strictEqual(requests[3]?.url, "https://elsewhere.example.com/v1/logs");
      assert.isUndefined(requests[3]?.headers.authorization);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "checks a different saved endpoint when its redacted form differs from override",
    () => {
      const runningUrl = "https://collector.example.com/v1/logs?api_key=running-secret";
      const savedUrl = "https://saved.example.com/v1/logs?api_key=saved-secret";
      const { requests, layer } = checkWith(
        200,
        {
          otlpLogsUrl: runningUrl,
          otlpLogsSource: "environment",
          otlpLogsExport: { ...DEFAULT_SIGNAL_EXPORT, headers: { authorization: "Bearer t3" } },
          otelEnvironment: OtelEnvironment.none,
        },
        undefined,
        { otlpLogsUrl: savedUrl },
      );
      return Effect.gen(function* () {
        yield* check({
          signal: "logs",
          url: "https://saved.example.com/v1/logs?api_key=REDACTED",
        });
        assert.strictEqual(requests[0]?.url, savedUrl);
        assert.isUndefined(requests[0]?.headers.authorization);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("checks the running endpoint when the saved endpoint is the running one", () => {
    const url = "https://collector.example.com/v1/logs?api_key=secret";
    const { requests, layer } = checkWith(
      200,
      {
        otlpLogsUrl: url,
        otlpLogsExport: { ...DEFAULT_SIGNAL_EXPORT, headers: { authorization: "Bearer t3" } },
        otelEnvironment: OtelEnvironment.none,
      },
      undefined,
      { otlpLogsUrl: url },
    );
    return Effect.gen(function* () {
      yield* check({
        signal: "logs",
        url: "https://collector.example.com/v1/logs?api_key=REDACTED",
      });
      assert.strictEqual(requests[0]?.url, url);
      assert.strictEqual(requests[0]?.headers.authorization, "Bearer t3");
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps endpoint URLs and credentials out of traces", () => {
    const url = "https://collector.example.com/v1/logs?api_key=query-secret";
    const { requests, layer } = checkWith(200, {
      otlpLogsUrl: url,
      otlpLogsExport: {
        ...DEFAULT_SIGNAL_EXPORT,
        headers: { "x-honeycomb-team": "header-secret" },
      },
      otelEnvironment: OtelEnvironment.none,
    });
    const recorded: Array<unknown> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          recorded.push({ name: span.name, attributes: Object.fromEntries(span.attributes) });
        };
        return span;
      },
    });
    return Effect.gen(function* () {
      yield* check({ signal: "logs", url }).pipe(Effect.withTracer(tracer));

      assert.strictEqual(requests[0]?.headers["x-honeycomb-team"], "header-secret");
      assert.notInclude(JSON.stringify(recorded), "secret");

      // Clients only see the redacted running URL; checking it checks the running endpoint.
      yield* check({
        signal: "logs",
        url: "https://collector.example.com/v1/logs?api_key=REDACTED",
      });
      assert.strictEqual(requests[1]?.url, url);
      assert.strictEqual(requests[1]?.headers["x-honeycomb-team"], "header-secret");
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not forward credentials through a receiver redirect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: Array<{ url: string; apiKey: string | undefined }> = [];
        const server = yield* HttpServer.HttpServer;
        yield* server.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            yield* request.text;
            requests.push({ url: request.url, apiKey: request.headers["x-api-key"] });
            return request.url === "/v1/traces"
              ? HttpServerResponse.redirect("/other", { status: 307 })
              : HttpServerResponse.empty({ status: 200 });
          }),
        );
        if (!NetAddress.isInetAddress(server.address)) {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        const url = `http://127.0.0.1:${server.address.port}/v1/traces`;
        const { layer } = checkWith(
          200,
          {
            otlpTracesUrl: url,
            otlpTracesExport: { ...DEFAULT_SIGNAL_EXPORT, headers: { "x-api-key": "secret" } },
          },
          FetchHttpClient.layer,
        );
        const result = yield* check({ signal: "traces", url }).pipe(Effect.provide(layer));

        assert.deepStrictEqual(result, { _tag: "Rejected", status: 307 });
        assert.deepStrictEqual(requests, [{ url: "/v1/traces", apiKey: "secret" }]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
