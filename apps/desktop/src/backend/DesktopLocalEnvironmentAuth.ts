import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import type { RemoteEnvironmentRequestError } from "@t3tools/client-runtime/rpc";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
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

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopHomeOwner from "./DesktopHomeOwner.ts";

// Each /oauth/token attempt may take 10 s, so a backend busy after ready needs several attempts.
const BOOTSTRAP_TRANSIENT_RETRY_TIMEOUT = Duration.seconds(60);
const BOOTSTRAP_TRANSIENT_RETRY_INTERVAL = Duration.millis(500);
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
  { cause: Schema.Defect() },
) {
  override get message(): string {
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
  }
>()("@t3tools/desktop/backend/DesktopLocalEnvironmentAuth") {}

/** @public */
export const make = Effect.gen(function* () {
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const desktopState = yield* DesktopState.DesktopState;
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const tokenRef = yield* Ref.make(Option.none<string>());
  const mutex = yield* Semaphore.make(1);

  const resolveAuthTarget = Effect.gen(function* () {
    const detachedHandoff = yield* Ref.get(desktopState.detachedBackendHandoff);
    if (Option.isSome(detachedHandoff)) {
      const handoff = detachedHandoff.value;
      if (!DesktopHomeOwner.isProcessAlive(handoff.pid)) {
        return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
      }
      const httpBaseUrl = yield* Effect.try({
        try: () => new URL(handoff.httpBaseUrl),
        catch: () => new DesktopLocalEnvironmentAuthBackendNotConfiguredError(),
      });
      return {
        httpBaseUrl,
        desktopBootstrapSecret: handoff.desktopBootstrapSecret,
        desktopBootstrapToken: handoff.desktopBootstrapToken,
        ensureReady: Ref.get(desktopState.detachedBackendHandoff).pipe(
          Effect.map(
            (current) =>
              Option.isSome(current) &&
              current.value.pid === handoff.pid &&
              DesktopHomeOwner.isProcessAlive(current.value.pid),
          ),
        ),
      } as const;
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
    return {
      httpBaseUrl: config.httpBaseUrl,
      desktopBootstrapSecret: config.bootstrap.desktopBootstrapSecret,
      desktopBootstrapToken: config.bootstrap.desktopBootstrapToken,
      ensureReady: primary.waitForReady(Duration.infinity),
    } as const;
  });

  const getBearerToken = mutex
    .withPermits(1)(
      Effect.gen(function* () {
        const cached = yield* Ref.get(tokenRef);
        if (Option.isSome(cached)) {
          return cached.value;
        }

        const target = yield* resolveAuthTarget;
        // Secret-authenticated backends accept the current window token; the launch token may be stale.
        const secret = target.desktopBootstrapSecret;
        const credential = !secret
          ? target.desktopBootstrapToken
          : yield* currentDesktopBootstrapToken(secret, yield* Clock.currentTimeMillis).pipe(
              Effect.provideService(Mac.Mac, mac),
            );
        if (!credential) {
          return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
        }
        const exchange = Effect.gen(function* () {
          // Each attempt goes only to a backend that is currently ready.
          if (!(yield* target.ensureReady)) {
            return yield* new DesktopLocalEnvironmentAuthBackendNotConfiguredError();
          }
          return yield* bootstrapRemoteBearerSession({
            httpBaseUrl: target.httpBaseUrl.href,
            credential,
            clientMetadata: {
              label: "T3 Code Desktop",
              deviceType: "desktop",
            },
          }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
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
              : new DesktopLocalEnvironmentAuthSessionBootstrapError({ cause }),
          ),
        );
        yield* Ref.set(tokenRef, Option.some(session.access_token));
        return session.access_token;
      }),
    )
    .pipe(Effect.withSpan("desktop.localEnvironmentAuth.getBearerToken"));

  return DesktopLocalEnvironmentAuth.of({ getBearerToken });
});

export const layer = Layer.effect(DesktopLocalEnvironmentAuth, make);
