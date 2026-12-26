import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as TestHost from "effect/ui/testing/TestHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { TelemetryTier } from "@t3tools/contracts/settings";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { SettingsCoreApi } from "../src/services/SettingsCoreApi.ts";
import { FakeClientErrors } from "../testkit/FakeClientErrors.ts";
import { makePlayApp, PlayServers } from "../testkit/PlayApp.ts";

/** The app over a primary host at `host`, on a device whose saved choice is `device`. */
const appAt = (options: { readonly device?: TelemetryTier; readonly host: TelemetryTier }) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/settings/about",
      ...(options.device === undefined
        ? {}
        : {
            storage: {
              local: {
                "t3code:client-settings:v1": JSON.stringify({ telemetryTier: options.device }),
              },
            },
          }),
      primary: {
        serverConfig: {
          observability: {
            logsDirectoryPath: "/workspace/.t3/logs",
            localTracingEnabled: false,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
            telemetry: { effectiveTier: options.host, configuredTier: options.host },
          },
        },
      },
    }),
    TestGlobalEvents.layer,
  );

const typeError = () => {
  const error = new TypeError("a private message");
  error.stack =
    "TypeError: a private message\n    at open (https://app.t3.codes/assets/index-abc.js:12:3)";
  return error;
};

/** Opens the app, then raises `typeError` as the window's uncaught error. */
const raiseOnOpenApp = Effect.gen(function* () {
  const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
  yield* play.expect(HtmlLocator.role("heading", { name: "Legal" })).toExist();
  const errors = yield* FakeClientErrors;
  yield* errors.raise({ source: "window.error", error: typeError() });
  yield* TestHost.settle;
  return errors;
});

const reports = Effect.map(PlayServers, (servers) => [...servers.primary.diagnostics.clientErrors]);

it.effect(
  "an uncaught error reaches the primary host as its class and app frames, once per place, as apps/web",
  () =>
    Effect.gen(function* () {
      const errors = yield* raiseOnOpenApp;
      // The same error from the same place again, and an error event with no error value.
      yield* errors.raise({ source: "window.error", error: typeError() });
      yield* errors.raise({ source: "window.error", error: null });
      yield* errors.raise({ source: "window.unhandledrejection", error: "declined" });
      yield* TestHost.settle;
      assert.deepStrictEqual(yield* reports, [
        {
          runtime: "web",
          source: "window.error",
          errorTag: "TypeError",
          appFrames: ["assets/index-abc.js:12"],
        },
        { runtime: "web", source: "window.unhandledrejection", errorTag: "string", appFrames: [] },
      ]);
    }).pipe(Effect.provide(appAt({ device: "full", host: "full" }))),
);

it.effect("a primary host below Full receives no error report", () =>
  Effect.gen(function* () {
    yield* raiseOnOpenApp;
    assert.deepStrictEqual(yield* reports, []);
  }).pipe(Effect.provide(appAt({ device: "full", host: "minimal" }))),
);

it.effect("a device below Full sends no error report until its choice turns Full", () =>
  Effect.gen(function* () {
    const errors = yield* raiseOnOpenApp;
    assert.deepStrictEqual(yield* reports, []);
    const settings = yield* SettingsCoreApi;
    yield* settings.updateClientSettings({ telemetryTier: "full" });
    yield* TestHost.settle;
    yield* errors.raise({ source: "window.error", error: typeError() });
    yield* TestHost.settle;
    assert.strictEqual((yield* reports).length, 1);
  }).pipe(Effect.provide(appAt({ host: "full" }))),
);
