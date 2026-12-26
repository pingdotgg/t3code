import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts/ipc";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
const BEARER_REFRESH_SKEW_MS = 60_000;
const TRANSIENT_BOOTSTRAP_STATUS_CODES = new Set([502, 503, 504]);

const isTransientBearerBootstrapError = (error: RemoteEnvironmentRequestError): boolean => {
  switch (error._tag) {
    case "RemoteEnvironmentAuthFetchError":
    case "RemoteEnvironmentAuthTimeoutError":
      return true;
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return TRANSIENT_BOOTSTRAP_STATUS_CODES.has(error.status);
    default:
      return false;
  }
};

export class DesktopLocalEnvironmentAuthBackendNotConfiguredError extends Schema.TaggedError<DesktopLocalEnvironmentAuthBackendNotConfiguredError>()(
  "DesktopLocalEnvironmentAuthBackendNotConfiguredError",
  {},
) {
  override get message(): string {
    return "Local backend is not configured.";
  }
}

export class DesktopLocalEnvironmentAuthSessionBootstrapError extends Schema.TaggedError<DesktopLocalEnvironmentAuthSessionBootstrapError>()(
  "DesktopLocalEnvironmentAuthSessionBootstrapError",
  {
    cause: Schema.Defect(),
    unansweredOn: Schema.optionalKey(Schema.Literals(["wildcard", "specific"])),
  },
) {
  override get message(): string {
    if (this.unansweredOn === "wildcard") {
      return m(
        msg(
          "The local T3 Code server didn't respond. Check whether a VPN or firewall is blocking local connections.",
        ),
      );
    }
    if (this.unansweredOn === "specific") return m(msg("The local T3 Code server didn't respond."));
    return "Failed to create the local desktop bearer session.";
  }
}

export const DesktopLocalEnvironmentAuthError = Schema.Union([
  DesktopLocalEnvironmentAuthBackendNotConfiguredError,
  DesktopLocalEnvironmentAuthSessionBootstrapError,
]);
export type DesktopLocalEnvironmentAuthError = typeof DesktopLocalEnvironmentAuthError.Type;

export class DesktopLocalEnvironmentAuth extends Context.Service<
  DesktopLocalEnvironmentAuth,
  {
    readonly getBearerToken: Effect.Effect<string, DesktopLocalEnvironmentAuthError>;
    /** Drops a token the server refused, so the next `getBearerToken` signs in again. */
    readonly forgetBearerToken: (token: string) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(
    Option.none<{ readonly token: string; readonly refreshAtMs: number }>(),
  );
  const mutex = yield* Semaphore.make(1);

  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const cached = yield* Ref.get(tokenRef);
        if (Option.isSome(cached) && (yield* Clock.currentTimeMillis) < cached.value.refreshAtMs) {
          return cached.value.token;
        }

        const instances = yield* pool.list;
        const primary = instances.find((instance) => instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
        if (primary === undefined || !(yield* primary.waitForReady(Duration.infinity))) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const configOption = yield* primary.currentConfig;
        if (Option.isNone(configOption)) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const config = configOption.value;
        // Secret-authenticated backends accept the current window token; the launch token may be stale.
        const secret = config.bootstrap.desktopBootstrapSecret;
        const credential =
          secret === undefined
            ? config.bootstrap.desktopBootstrapToken
            : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis).pipe(
                Effect.provideService(Mac.Mac, mac),
              );
        if (!credential) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        // The outer deadline hides the last attempt. Once headers arrive the server
        // has answered, even if reading the token body later times out.
        let unanswered = false;
        const authClient = HttpClient.tap(httpClient, () =>
          Effect.sync(() => {
            unanswered = false;
          }),
        );
        const exchange = Effect.gen(function* () {
          unanswered = false;
          // Each attempt goes only to a backend that is currently ready.
          if (!(yield* primary.waitForReady(Duration.infinity))) {
            return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
          }
          unanswered = true;
          return yield* bootstrapRemoteBearerSession({
            httpBaseUrl: config.httpBaseUrl.href,
            credential,
            clientMetadata: {
              label: "T3 Code Desktop",
              deviceType: "desktop",
            },
          }).pipe(Effect.provideService(HttpClient.HttpClient, authClient));
        });
        const session = yield* exchange.pipe(
          Effect.retry({
            while: (error) =>
              error._tag !== "DesktopLocalEnvironmentAuthBackendNotConfiguredError" &&
              isTransientBearerBootstrapError(error),
            schedule: Schedule.spaced(BOOTSTRAP_TRANSIENT_RETRY_INTERVAL),
          }),
          Effect.timeout(BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT),
          Effect.mapError((cause) =>
            cause._tag === "DesktopLocalEnvironmentAuthBackendNotConfiguredError"
              ? cause
              : new DesktopLocalEnvironmentAuthSessionBootstrapError({
                  cause,
                  ...(cause._tag === "TimeoutError" && unanswered
                    ? {
                        unansweredOn: isWildcardHost(config.bootstrap.host)
                          ? "wildcard"
                          : "specific",
                      }
                    : {}),
                }),
          ),
        );
        const refreshAtMs =
          (yield* Clock.currentTimeMillis) + session.expires_in * 1_000 - BEARER_REFRESH_SKEW_MS;
        yield* Ref.set(tokenRef, Option.some({ token: session.access_token, refreshAtMs }));
        return session.access_token;
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  const forgetBearerToken = (token: string) =>
    Ref.update(
      tokenRef,
      Option.filter((cached) => cached.token !== token),
    );

  return DesktopLocalEnvironmentAuth.of({ getBearerToken, forgetBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
