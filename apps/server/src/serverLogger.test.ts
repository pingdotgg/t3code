import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";

import { ExternalLauncherBrowserSpawnError } from "@t3tools/contracts/editor";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ServerLogger from "./serverLogger.ts";
import * as ServerSettings from "./serverSettings.ts";
import {
  announceStartupPairingUrl,
  logBrowserAutoOpenUnavailable,
  maybeOpenBrowser,
  openStartupBrowser,
} from "./serverRuntimeStartup.ts";

const layerCollector = (bodies: Array<string>) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        bodies.push(
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        );
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
      }),
    ),
  );

const layerConfig = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) =>
      ServerConfig.make({
        ...config,
        logLevel: "Info",
        traceTimingEnabled: false,
        traceMaxBytes: 1024,
        traceMaxFiles: 1,
        ...overrides,
      }),
    ),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-server-logger-test-" }).pipe(
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      ),
    ),
  );

const layerExternalLauncher = (
  launchBrowser: ExternalLauncher.ExternalLauncher["Service"]["launchBrowser"],
) =>
  Layer.succeed(
    ExternalLauncher.ExternalLauncher,
    ExternalLauncher.ExternalLauncher.of({
      resolveAvailableEditors: () => Effect.succeed([]),
      resolveFileManagerRevealKind: () => Effect.undefined,
      resolveSettledAvailableEditors: () => Effect.succeed([]),
      resolveSettledFileManagerRevealKind: () => Effect.undefined,
      launchBrowser,
      launchEditor: () => Effect.void,
    }),
  );

/**
 * Runs `program` inside a span so the tracer logger has somewhere to attach an
 * event, then reports both what the collector received and what landed on the span.
 */
const logInSpanThrough = (
  overrides: Partial<ServerConfig.ServerConfig["Service"]>,
  program: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const bodies: Array<string> = [];
    const spans: Array<Tracer.NativeSpan> = [];
    const layerTracer = Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span: (spanOptions) => {
          const span = new Tracer.NativeSpan(spanOptions);
          spans.push(span);
          return span;
        },
      }),
    );
    yield* program.pipe(
      Effect.withSpan("server-logger-test"),
      Effect.provide(
        Layer.mergeAll(
          ServerLogger.layer.pipe(
            Layer.provide(layerConfig(overrides)),
            Layer.provide(layerCollector(bodies)),
          ),
          layerTracer,
        ),
      ),
    );
    return { bodies, spans };
  });

const printedLines = Effect.map(TestConsole.logLines, (lines) =>
  lines.map((line) => (Array.isArray(line) ? line.join(" ") : String(line))),
);

describe("ServerLoggerLive", () => {
  it.effect("exports logged request failures without their connection tickets", () =>
    Effect.gen(function* () {
      const { bodies } = yield* logInSpanThrough(
        { otlpLogsUrl: "https://collector.example.com/v1/logs" },
        Effect.logError(
          Cause.die(
            new Error("RequestParseError (GET /ws?wsTicket=ticket-secret&dpop=proof-secret)"),
          ),
        ),
      );

      const body = bodies.join("\n");
      assert.include(body, "wsTicket=<redacted>&dpop=<redacted>");
      assert.notInclude(body, "ticket-secret");
      assert.notInclude(body, "proof-secret");
    }),
  );

  it.effect("prints the reason below a logged error without its connection ticket", () =>
    Effect.gen(function* () {
      const reason = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request: HttpClientRequest.get("http://localhost:3773/ws?wsTicket=ticket-secret"),
          cause: new Error("bad port"),
        }),
      });
      yield* logInSpanThrough(
        {},
        Effect.logWarning("Connection failed", {
          cause: new ExternalLauncherBrowserSpawnError({
            target: "http://localhost:3773",
            command: "xdg-open",
            args: [],
            cause: reason,
          }),
        }),
      );

      const printed = (yield* TestConsole.logLines)
        .map((line) => (Array.isArray(line) ? NodeUtil.format(...line) : NodeUtil.format(line)))
        .join("\n");
      assert.include(printed, "command: 'xdg-open'");
      assert.include(printed, "bad port");
      assert.include(printed, "wsTicket=<redacted>");
      assert.notInclude(printed, "ticket-secret");
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  describe("startup pairing URL", () => {
    const pairingToken = "PAIRTOKEN7Q4K9";
    const pairingUrl = `http://localhost:3773/pair#token=${pairingToken}`;
    const announce = announceStartupPairingUrl(pairingUrl).pipe(
      Effect.andThen(logBrowserAutoOpenUnavailable),
    );

    it.effect("prints the full URL but keeps its token out of exported log records", () =>
      Effect.gen(function* () {
        const { bodies } = yield* logInSpanThrough(
          { otlpLogsUrl: "https://collector.example.com/v1/logs" },
          announce,
        );

        const body = bodies.join("\n");
        assert.include(body, "Authentication required");
        assert.notInclude(body, pairingToken);
        const printed = yield* printedLines;
        assert.isTrue(printed.some((line) => line.trim() === `pairingUrl: ${pairingUrl}`));
      }).pipe(Effect.provide(TestConsole.layer)),
    );

    it.effect("prints the pairing URL and opens the browser on the server's own URL", () =>
      Effect.gen(function* () {
        const launched: Array<string> = [];
        let issuedPairingUrl: string | undefined;
        const layerAuth = Layer.effect(
          EnvironmentAuth.EnvironmentAuth,
          Effect.map(EnvironmentAuth.EnvironmentAuth, (real) =>
            EnvironmentAuth.EnvironmentAuth.of({
              ...real,
              issueStartupPairingUrl: (baseUrl) =>
                real.issueStartupPairingUrl(baseUrl).pipe(
                  Effect.tap((url) =>
                    Effect.sync(() => {
                      issuedPairingUrl = url;
                    }),
                  ),
                ),
            }),
          ),
        ).pipe(
          Layer.provide(EnvironmentAuth.layer),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(Sqlite.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provideMerge(layerConfig({ host: "localhost", port: 3773 })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        yield* openStartupBrowser.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerAuth,
              layerExternalLauncher((target) => Effect.sync(() => void launched.push(target))),
            ),
          ),
        );

        // Another OS account can read a launcher's command line, so the token stays off it.
        assert.deepStrictEqual(launched, ["http://localhost:3773"]);
        assert.isDefined(issuedPairingUrl);
        assert.isTrue(issuedPairingUrl.startsWith("http://localhost:3773/pair#token="));
        const printed = yield* printedLines;
        assert.isTrue(printed.some((line) => line.trim() === `pairingUrl: ${issuedPairingUrl}`));
      }).pipe(Effect.provide(TestConsole.layer)),
    );

    it.effect("keeps the token out of traces when the browser fails to open", () =>
      Effect.gen(function* () {
        const failingLaunch = maybeOpenBrowser(pairingUrl).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerConfig({ noBrowser: false }),
              layerExternalLauncher((target) =>
                Effect.fail(
                  new ExternalLauncherBrowserSpawnError({
                    target,
                    command: "xdg-open",
                    args: [target],
                    cause: new Error("spawn xdg-open ENOENT"),
                  }),
                ).pipe(Effect.withSpan("externalLauncher.launchBrowser")),
              ),
            ),
          ),
        );
        const { spans } = yield* logInSpanThrough({}, failingLaunch);

        const recorded = JSON.stringify(
          spans.map((span) => ({
            name: span.name,
            events: span.events.map(([name, , attributes]) => [name, attributes]),
            exit:
              span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
                ? Cause.pretty(span.status.exit.cause)
                : null,
          })),
        );
        assert.include(recorded, "browser auto-open unavailable");
        assert.notInclude(recorded, pairingToken);
      }),
    );
  });
});
