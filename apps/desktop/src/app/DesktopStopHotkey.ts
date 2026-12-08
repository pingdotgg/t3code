import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import * as Electron from "electron";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

export const DESKTOP_STOP_ACCELERATOR = "CommandOrControl+Alt+Shift+S";
export const DESKTOP_STOP_PATH = "/api/vanator/desktop/stop";
const STOP_REQUEST_TIMEOUT = Duration.seconds(2);

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-stop-hotkey");

export class DesktopStopHotkey extends Context.Service<
  DesktopStopHotkey,
  {
    readonly initialize: Effect.Effect<void>;
    readonly trigger: Effect.Effect<void>;
    readonly unregister: Effect.Effect<void>;
  }
>()("@t3tools/desktop/app/DesktopStopHotkey") {}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const backendPool = yield* DesktopBackendPool.DesktopBackendPool;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const httpClient = yield* HttpClient.HttpClient;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());

  let registered = false;

  const unregister = Effect.sync(() => {
    if (!registered) return;
    registered = false;
    try {
      Electron.globalShortcut.unregister(DESKTOP_STOP_ACCELERATOR);
    } catch {}
  });

  const trigger = Effect.gen(function* () {
    const primary = yield* backendPool.primary;
    const configOption = yield* primary.currentConfig;
    if (Option.isNone(configOption)) {
      yield* logWarning("desktop stop hotkey skipped: primary backend not configured");
      return;
    }
    const token = yield* localAuth.getBearerToken.pipe(Effect.timeout(STOP_REQUEST_TIMEOUT));
    const url = new URL(DESKTOP_STOP_PATH, configOption.value.httpBaseUrl).href;
    const response = yield* httpClient
      .post(url, {
        headers: { authorization: `Bearer ${token}` },
      })
      .pipe(Effect.timeout(STOP_REQUEST_TIMEOUT));
    if (response.status >= 200 && response.status < 300) {
      const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
      yield* logInfo("desktop stop hotkey completed", { status: response.status, body });
      return;
    }
    yield* logWarning("desktop stop hotkey returned non-OK status", {
      status: response.status,
    });
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("desktop stop hotkey failed", { error: Cause.pretty(cause) }),
    ),
    Effect.withSpan("desktop.stopHotkey.trigger"),
  );

  const initialize = Effect.gen(function* () {
    if (environment.platform !== "win32") return;
    const settings = yield* appSettings.get;
    if (!settings.localEnvironmentEnabled) return;
    if (registered) return;

    const registerOutcome = yield* Effect.try({
      try: () =>
        Electron.globalShortcut.register(DESKTOP_STOP_ACCELERATOR, () => {
          runFork(trigger);
        }),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);
    if (registerOutcome._tag === "Failure") {
      yield* logWarning("desktop stop hotkey registration threw", {
        accelerator: DESKTOP_STOP_ACCELERATOR,
        error: registerOutcome.failure,
      });
      return;
    }
    if (!registerOutcome.success) {
      yield* logWarning("desktop stop hotkey registration failed", {
        accelerator: DESKTOP_STOP_ACCELERATOR,
      });
      return;
    }
    registered = true;
    yield* logInfo("desktop stop hotkey registered", {
      accelerator: DESKTOP_STOP_ACCELERATOR,
    });
  }).pipe(Effect.withSpan("desktop.stopHotkey.initialize"));

  yield* Effect.addFinalizer(() => unregister);

  return DesktopStopHotkey.of({ initialize, trigger, unregister });
});

export const layer = Layer.effect(DesktopStopHotkey, make);
