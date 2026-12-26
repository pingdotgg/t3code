/**
 * Minimal anonymous install ping for Cue. Sends only install id hash, version,
 * OS, arch, server mode, channel, build kind, and internal-device flag once at
 * startup and once every 24 hours. Honors the same opt-out controls as
 * AnalyticsService and never writes an anonymous id while opted out.
 */
import type { ClientOs } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { getTelemetryIdentity } from "./Identify.ts";

export const DEFAULT_INSTALL_PING_URL = "https://stats.cue.heyparley.app/ping";

const PING_INTERVAL = Duration.hours(24);
const PING_TIMEOUT = Duration.seconds(10);
const SHELL_CONSENT_POLL = Duration.millis(250);
const SHELL_CONSENT_MAX_POLLS = 20;
const DISABLED_URL_VALUES = new Set(["", "0", "false", "no", "none", "off"]);

const PingUrlConfig = Config.String("T3CODE_PING_URL").pipe(Config.option);

function resolvePingUrl(configured: Option.Option<string>, buildKind: string): string | undefined {
  if (Option.isSome(configured)) {
    const trimmed = configured.value.trim();
    if (DISABLED_URL_VALUES.has(trimmed.toLowerCase())) return undefined;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? trimmed : undefined;
    } catch {
      return undefined;
    }
  }
  if (buildKind === "dev" || buildKind === "localtest") return undefined;
  return DEFAULT_INSTALL_PING_URL;
}

function serverOsFromNodePlatform(platform: string): ClientOs {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    default:
      return "other";
  }
}

export class InstallPing extends Context.Service<
  InstallPing,
  {
    /** Sends one ping now if enabled and configured; returns whether it succeeded. */
    readonly pingNow: Effect.Effect<boolean>;
  }
>()("t3/telemetry/InstallPing") {}

const make = Effect.gen(function* () {
  const analytics = yield* AnalyticsService.AnalyticsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const httpClient = yield* HttpClient.HttpClient;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const hostEnvironment = yield* HostProcess.Environment;
  const buildKind = yield* AnalyticsService.serverBuildKind;
  const configuredUrl = yield* PingUrlConfig;
  const pingUrl = resolvePingUrl(configuredUrl, buildKind);
  const identityContext = yield* Effect.context<Effect.Services<typeof getTelemetryIdentity>>();

  const waitForShellConsent = Effect.gen(function* () {
    for (let attempt = 0; attempt < SHELL_CONSENT_MAX_POLLS; attempt += 1) {
      if (hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1") return true;
      yield* Effect.sleep(SHELL_CONSENT_POLL);
    }
    return hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1";
  });

  const pingNow = Effect.gen(function* () {
    if (pingUrl === undefined) return false;
    if (!(yield* waitForShellConsent)) return false;

    const preference = yield* analytics.preference;
    if (!preference.enabled) return false;

    const { installId } = yield* getTelemetryIdentity.pipe(Effect.provideContext(identityContext));
    if (installId === null) return false;

    const internal = yield* analytics.internalDevice;
    const payload = {
      installId,
      version: packageJson.version,
      os: serverOsFromNodePlatform(hostPlatform),
      arch: hostArchitecture,
      mode: serverConfig.mode,
      channel: ServerConfig.telemetryChannel,
      buildKind,
      internal,
    };

    return yield* HttpClientRequest.post(pingUrl).pipe(
      HttpClientRequest.bodyJson(payload),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(PING_TIMEOUT),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logDebug("Install ping failed", { cause }).pipe(Effect.as(false)),
      ),
    );
  }).pipe(Effect.withSpan("InstallPing.pingNow"));

  if (pingUrl !== undefined) {
    yield* pingNow.pipe(
      Effect.andThen(Effect.forever(Effect.sleep(PING_INTERVAL).pipe(Effect.andThen(pingNow)))),
      Effect.forkScoped,
    );
  }

  return InstallPing.of({ pingNow });
});

export const layer = Layer.effect(InstallPing, make);
