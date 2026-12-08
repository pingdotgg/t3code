import type * as DaytonaSandboxes from "@distilled.cloud/daytona-v2/sandboxes";
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SandboxProvider from "../SandboxProvider.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

export const DAYTONA_V2_PROVIDER_KIND = "daytona_v2" as const;
export const DAYTONA_V2_ENVIRONMENT_LABEL = "t3.environment_id";
/**
 * The relay account that may wake the sandbox. An environment id is self-asserted when an
 * account links an environment, so the id alone does not prove who owns the sandbox.
 */
export const DAYTONA_V2_OWNER_LABEL = "t3.user_id";
export const DAYTONA_V2_DEFAULT_REGION = "us-east-ash-1";
export const DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
export const DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS = 86_400;
export const DAYTONA_V2_DEFAULT_WAKE_TIMEOUT_MS = 30_000;

export type DaytonaV2SandboxStatus = DaytonaSandboxes.SandboxStatus;

export interface DaytonaV2ProviderOptions {
  readonly defaultRegion: string;
  readonly defaultImage?: string;
  readonly defaultIdleTimeoutSeconds: number;
  readonly defaultMaxSessionTimeoutSeconds: number;
  readonly defaultWakeTimeoutMs: number;
}

export class DaytonaV2Config extends Context.Service<DaytonaV2Config, DaytonaV2ProviderOptions>()(
  "@t3tools/sandbox-core/daytona/DaytonaV2SandboxProvider/DaytonaV2Config",
) {}

export const defaultConfig: DaytonaV2ProviderOptions = {
  defaultRegion: DAYTONA_V2_DEFAULT_REGION,
  defaultIdleTimeoutSeconds: DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
  defaultMaxSessionTimeoutSeconds: DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
  defaultWakeTimeoutMs: DAYTONA_V2_DEFAULT_WAKE_TIMEOUT_MS,
};

export const layerConfig = (overrides: Partial<DaytonaV2ProviderOptions> = {}) =>
  Layer.succeed(DaytonaV2Config, DaytonaV2Config.of({ ...defaultConfig, ...overrides }));

export const layerDefaultConfig = layerConfig();

const KNOWN_STATUSES = new Set<string>([
  "queued",
  "pending",
  "assigned",
  "booting",
  "running",
  "pausing",
  "paused",
  "stopping",
  "stopped",
  "deleting",
  "deleted",
  "failed",
  "lost",
]);

const DEAD_STATUSES = new Set<DaytonaV2SandboxStatus>(["failed", "lost", "deleting", "deleted"]);

function normalizeStatus(status: string): DaytonaV2SandboxStatus {
  return KNOWN_STATUSES.has(status) ? (status as DaytonaV2SandboxStatus) : "failed";
}

function isNotFoundCause(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  if ("_tag" in cause && (cause._tag === "NotFound" || cause._tag === "SandboxNotFound")) {
    return true;
  }
  return "status" in cause && cause.status === 404;
}

function mapWakeCause(environmentId: string, externalId: string) {
  return (
    cause: unknown,
  ): SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxWakeError =>
    isNotFoundCause(cause)
      ? new SandboxProvider.SandboxNotFoundError({
          environmentId,
          providerKind: DAYTONA_V2_PROVIDER_KIND,
          externalId,
          cause,
        })
      : new SandboxProvider.SandboxWakeError({
          environmentId,
          providerKind: DAYTONA_V2_PROVIDER_KIND,
          externalId,
          reason: "provider_failure",
          cause,
        });
}

const make = Effect.gen(function* () {
  const pool = yield* DaytonaV2SandboxPool.DaytonaV2SandboxPool;
  const config = yield* DaytonaV2Config;

  const create = Effect.fn("DaytonaV2SandboxProvider.create")(function* (
    request: SandboxProvider.SandboxCreateRequest,
  ): Effect.fn.Return<
    SandboxProvider.SandboxCreateResponse,
    SandboxProvider.SandboxProvisionError
  > {
    const regionId = request.region ?? config.defaultRegion;
    const image = request.image ?? config.defaultImage;
    const { client, runtimeContext } = yield* pool.resolve(request.providerInstanceId).pipe(
      Effect.mapError(
        (cause) =>
          new SandboxProvider.SandboxProvisionError({
            environmentId: request.environmentId,
            providerKind: DAYTONA_V2_PROVIDER_KIND,
            operation: "create",
            reason: "provider_failure",
            cause,
          }),
      ),
    );
    const sandbox = yield* client
      .create({
        name: request.environmentId,
        region_id: regionId,
        region: regionId,
        ...(image === undefined ? {} : { image }),
        ports: [],
        persistent: request.persistent ?? true,
        lifecycle_policy: {
          idle_expiry_seconds: request.idleTimeoutSeconds ?? config.defaultIdleTimeoutSeconds,
          on_idle_timeout: "pause",
          on_timeout: "pause",
          timeout_seconds: config.defaultMaxSessionTimeoutSeconds,
          wake_on_request: false,
        },
        ...(request.env === undefined ? {} : { env: { ...request.env } }),
        labels: {
          ...request.labels,
          [DAYTONA_V2_ENVIRONMENT_LABEL]: request.environmentId,
        },
      })
      .pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(
          (cause) =>
            new SandboxProvider.SandboxProvisionError({
              environmentId: request.environmentId,
              providerKind: DAYTONA_V2_PROVIDER_KIND,
              operation: "create",
              reason: "provider_failure",
              cause,
            }),
        ),
      );

    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const resolvedRegion = sandbox.regionId || regionId;
    return {
      environmentId: request.environmentId,
      ref: {
        providerKind: DAYTONA_V2_PROVIDER_KIND,
        providerInstanceId: request.providerInstanceId,
        externalId: sandbox.sandboxId,
      },
      // `CreateSandboxClient.create` waits until the sandbox reaches `running`.
      state: "running",
      createdAt,
      ...(resolvedRegion ? { region: resolvedRegion } : {}),
    };
  });

  // Bounds the whole wake, the reads before the resume included, so a caller can budget for it.
  const withWakeDeadline = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    request: SandboxProvider.SandboxWakeRequest,
  ) =>
    effect.pipe(
      Effect.timeoutOption(Duration.millis(request.timeoutMs ?? config.defaultWakeTimeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new SandboxProvider.SandboxWakeError({
                environmentId: request.environmentId,
                providerKind: DAYTONA_V2_PROVIDER_KIND,
                externalId: request.ref.externalId,
                reason: "timeout",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const openSandbox = Effect.fnUntraced(function* (request: SandboxProvider.SandboxWakeRequest) {
    const mapError = mapWakeCause(request.environmentId, request.ref.externalId);
    const { client, runtimeContext } = yield* pool
      .resolve(request.ref.providerInstanceId)
      .pipe(Effect.mapError(mapError));
    const run = <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
      eff.pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(mapError),
      );
    const handle = yield* run(client.get(request.ref.externalId));
    if (handle === undefined) {
      return yield* new SandboxProvider.SandboxNotFoundError({
        environmentId: request.environmentId,
        providerKind: DAYTONA_V2_PROVIDER_KIND,
        externalId: request.ref.externalId,
      });
    }
    const waitMs = Math.min(
      60_000,
      Math.max(1, Math.floor(request.timeoutMs ?? config.defaultWakeTimeoutMs)),
    );
    const invalidState = new SandboxProvider.SandboxWakeError({
      environmentId: request.environmentId,
      providerKind: DAYTONA_V2_PROVIDER_KIND,
      externalId: request.ref.externalId,
      reason: "invalid_state",
    });
    // Daytona holds each read until the sandbox runs or settles, so a pausing or stopping
    // sandbox comes back paused or stopped. A settled sandbox is resumed or started once.
    const untilRunning = Effect.fnUntraced(function* (first: DaytonaV2SandboxStatus) {
      let status = first;
      let issued = false;
      while (status !== "running") {
        if (DEAD_STATUSES.has(status)) return yield* invalidState;
        if (status === "paused" || status === "stopped") {
          if (issued) return yield* invalidState;
          issued = true;
          yield* status === "paused" ? run(handle.resumeSandbox()) : run(handle.startSandbox());
        }
        status = normalizeStatus(
          (yield* run(handle.getSandbox({ wait: "running", timeout_ms: waitMs }))).status,
        );
      }
    });
    return { handle, run, untilRunning };
  });

  const wake = Effect.fn("DaytonaV2SandboxProvider.wake")(function* (
    request: SandboxProvider.SandboxWakeRequest,
  ): Effect.fn.Return<
    SandboxProvider.SandboxWakeResponse,
    SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxWakeError
  > {
    const { handle, run, untilRunning } = yield* openSandbox(request);
    const status = normalizeStatus((yield* run(handle.getSandbox())).status);
    yield* untilRunning(status);
    return {
      environmentId: request.environmentId,
      ref: request.ref,
      state: "running",
      outcome: status === "running" ? "already_running" : "woken",
      wokeAt: DateTime.formatIso(yield* DateTime.now),
    };
  }, withWakeDeadline);

  const restart = Effect.fn("DaytonaV2SandboxProvider.restart")(function* (
    request: SandboxProvider.SandboxWakeRequest,
  ): Effect.fn.Return<
    void,
    SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxWakeError
  > {
    const { handle, run, untilRunning } = yield* openSandbox(request);
    const operation = yield* run(handle.restartSandbox());
    // A restart that settles stopped is started; the caller's readiness check covers the reboot.
    yield* untilRunning(normalizeStatus(operation.status));
  }, withWakeDeadline);

  return SandboxProvider.SandboxProvider.of({ create, wake, restart });
});

export const layer = Layer.effect(SandboxProvider.SandboxProvider, make);
