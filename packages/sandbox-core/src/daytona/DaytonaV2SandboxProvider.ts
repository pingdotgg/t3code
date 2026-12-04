import type * as DaytonaSandboxes from "@distilled.cloud/daytona-v2/sandboxes";
import type {
  SandboxCapabilities,
  SandboxCreateRequest,
  SandboxCreateResponse,
  SandboxDestroyRequest,
  SandboxDestroyResponse,
  SandboxPauseRequest,
  SandboxPauseResponse,
  SandboxState,
  SandboxStatusRequest,
  SandboxStatusResponse,
  SandboxWakeRequest,
  SandboxWakeResponse,
} from "@t3tools/contracts/sandbox";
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
export const DAYTONA_V2_DEFAULT_WAKE_POLL_INTERVAL_MS = 200;

export const DAYTONA_V2_CAPABILITIES: SandboxCapabilities = {
  supportsPause: true,
  supportsResume: true,
  supportsPersistentStorage: true,
  supportsPrivateNetworking: true,
};

export type DaytonaV2SandboxStatus = DaytonaSandboxes.SandboxStatus;

export interface DaytonaV2ProviderOptions {
  readonly defaultRegion: string;
  readonly defaultImage?: string;
  readonly defaultIdleTimeoutSeconds: number;
  readonly defaultMaxSessionTimeoutSeconds: number;
  readonly defaultWakeTimeoutMs: number;
  readonly wakePollIntervalMs: number;
}

export class DaytonaV2Config extends Context.Service<DaytonaV2Config, DaytonaV2ProviderOptions>()(
  "@t3tools/sandbox-core/daytona/DaytonaV2SandboxProvider/DaytonaV2Config",
) {}

export const defaultConfig: DaytonaV2ProviderOptions = {
  defaultRegion: DAYTONA_V2_DEFAULT_REGION,
  defaultIdleTimeoutSeconds: DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
  defaultMaxSessionTimeoutSeconds: DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
  defaultWakeTimeoutMs: DAYTONA_V2_DEFAULT_WAKE_TIMEOUT_MS,
  wakePollIntervalMs: DAYTONA_V2_DEFAULT_WAKE_POLL_INTERVAL_MS,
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

function normalizeStatus(status: string): DaytonaV2SandboxStatus {
  return KNOWN_STATUSES.has(status) ? (status as DaytonaV2SandboxStatus) : "failed";
}

export function mapDaytonaV2State(status: DaytonaV2SandboxStatus): SandboxState {
  switch (status) {
    case "queued":
    case "pending":
    case "assigned":
    case "booting":
      return "creating";
    case "running":
      return "running";
    case "pausing":
    case "paused":
      return "paused";
    case "stopping":
    case "stopped":
    case "deleting":
    case "deleted":
      return "stopped";
    case "failed":
    case "lost":
      return "error";
  }
}

function isNotFoundCause(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  if ("_tag" in cause && (cause._tag === "NotFound" || cause._tag === "SandboxNotFound")) {
    return true;
  }
  return "status" in cause && cause.status === 404;
}

function mapProvisionError(
  operation: SandboxProvider.SandboxProvisionOperation,
  environmentId: string,
  externalId: string | undefined,
) {
  return (
    cause: unknown,
  ): SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxProvisionError =>
    isNotFoundCause(cause) && externalId !== undefined
      ? new SandboxProvider.SandboxNotFoundError({
          environmentId,
          providerKind: DAYTONA_V2_PROVIDER_KIND,
          externalId,
          cause,
        })
      : new SandboxProvider.SandboxProvisionError({
          environmentId,
          providerKind: DAYTONA_V2_PROVIDER_KIND,
          operation,
          reason: "provider_failure",
          ...(externalId === undefined ? {} : { externalId }),
          cause,
        });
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

export const makeAdapter: Effect.Effect<
  SandboxProvider.SandboxProviderAdapter,
  never,
  DaytonaV2SandboxPool.DaytonaV2SandboxPool | DaytonaV2Config
> = Effect.gen(function* () {
  const pool = yield* DaytonaV2SandboxPool.DaytonaV2SandboxPool;
  const config = yield* DaytonaV2Config;

  const create = Effect.fn("DaytonaV2SandboxProvider.create")(function* (
    request: SandboxCreateRequest,
  ): Effect.fn.Return<SandboxCreateResponse, SandboxProvider.SandboxProvisionError> {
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
      capabilities: DAYTONA_V2_CAPABILITIES,
      createdAt,
      ...(resolvedRegion ? { region: resolvedRegion } : {}),
    };
  });

  // Bounds the whole wake, the reads before the resume included, so a caller can budget for it.
  const withWakeDeadline = <E, R>(
    effect: Effect.Effect<SandboxWakeResponse, E, R>,
    request: SandboxWakeRequest,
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

  const wake = Effect.fn("DaytonaV2SandboxProvider.wake")(function* (
    request: SandboxWakeRequest,
  ): Effect.fn.Return<
    SandboxWakeResponse,
    SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxWakeError
  > {
    const timeoutMs = request.timeoutMs ?? config.defaultWakeTimeoutMs;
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

    const initial = yield* run(handle.getSandbox());
    const initialStatus = normalizeStatus(initial.status);
    if (initialStatus === "running") {
      return {
        environmentId: request.environmentId,
        ref: request.ref,
        state: "running",
        outcome: "already_running",
        wokeAt: DateTime.formatIso(yield* DateTime.now),
      };
    }

    const clampedWaitMs = Math.min(60_000, Math.max(1, Math.floor(timeoutMs)));
    const wakeUntilRunning = Effect.gen(function* () {
      let currentStatus: DaytonaV2SandboxStatus = initialStatus;
      let resumeIssued = false;
      let startIssued = false;

      while (true) {
        let justIssuedWake = false;
        switch (currentStatus) {
          case "running":
            return {
              environmentId: request.environmentId,
              ref: request.ref,
              state: "running" as const,
              outcome: "woken" as const,
              wokeAt: DateTime.formatIso(yield* DateTime.now),
            };
          case "failed":
          case "lost":
          case "deleting":
          case "deleted":
            return yield* new SandboxProvider.SandboxWakeError({
              environmentId: request.environmentId,
              providerKind: DAYTONA_V2_PROVIDER_KIND,
              externalId: request.ref.externalId,
              reason: "invalid_state",
            });
          case "paused":
            if (!resumeIssued) {
              resumeIssued = true;
              justIssuedWake = true;
              const op = yield* run(handle.resumeSandbox());
              currentStatus = normalizeStatus(op.status);
              if (currentStatus === "running") continue;
            }
            break;
          case "stopped":
            if (!startIssued) {
              startIssued = true;
              justIssuedWake = true;
              const op = yield* run(handle.startSandbox());
              currentStatus = normalizeStatus(op.status);
              if (currentStatus === "running") continue;
            }
            break;
          case "queued":
          case "pending":
          case "assigned":
          case "booting":
          case "pausing":
          case "stopping":
            break;
        }
        // After issuing resume/start, go straight into Daytona's server-side `wait=running` long-poll.
        if (!justIssuedWake) {
          yield* Effect.sleep(Duration.millis(config.wakePollIntervalMs));
        }
        const next = yield* run(
          handle.getSandbox(
            resumeIssued || startIssued
              ? { wait: "running", timeout_ms: clampedWaitMs }
              : undefined,
          ),
        );
        currentStatus = normalizeStatus(next.status);
      }
    });

    return yield* wakeUntilRunning;
  }, withWakeDeadline);

  const pause = Effect.fn("DaytonaV2SandboxProvider.pause")(function* (
    request: SandboxPauseRequest,
  ): Effect.fn.Return<
    SandboxPauseResponse,
    SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxProvisionError
  > {
    const mapError = mapProvisionError("pause", request.environmentId, request.ref.externalId);
    const { client, runtimeContext } = yield* pool
      .resolve(request.ref.providerInstanceId)
      .pipe(Effect.mapError(mapError));
    const handle = yield* client
      .get(request.ref.externalId)
      .pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(mapError),
      );
    if (handle === undefined) {
      return yield* new SandboxProvider.SandboxNotFoundError({
        environmentId: request.environmentId,
        providerKind: DAYTONA_V2_PROVIDER_KIND,
        externalId: request.ref.externalId,
      });
    }
    const op = yield* handle
      .pauseSandbox()
      .pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(mapError),
      );
    return {
      environmentId: request.environmentId,
      ref: request.ref,
      state: mapDaytonaV2State(normalizeStatus(op.status)),
      pausedAt: DateTime.formatIso(yield* DateTime.now),
    };
  });

  const status = Effect.fn("DaytonaV2SandboxProvider.status")(function* (
    request: SandboxStatusRequest,
  ): Effect.fn.Return<
    SandboxStatusResponse,
    SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxProvisionError
  > {
    const mapError = mapProvisionError("status", request.environmentId, request.ref.externalId);
    const { client, runtimeContext } = yield* pool
      .resolve(request.ref.providerInstanceId)
      .pipe(Effect.mapError(mapError));
    const handle = yield* client
      .get(request.ref.externalId)
      .pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(mapError),
      );
    if (handle === undefined) {
      return yield* new SandboxProvider.SandboxNotFoundError({
        environmentId: request.environmentId,
        providerKind: DAYTONA_V2_PROVIDER_KIND,
        externalId: request.ref.externalId,
      });
    }
    const record = yield* handle
      .getSandbox()
      .pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(mapError),
      );
    return {
      environmentId: request.environmentId,
      ref: request.ref,
      state: mapDaytonaV2State(normalizeStatus(record.status)),
      capabilities: DAYTONA_V2_CAPABILITIES,
      updatedAt: record.updated_at ?? DateTime.formatIso(yield* DateTime.now),
      ...(record.region_id ? { region: record.region_id } : {}),
    };
  });

  const destroy = Effect.fn("DaytonaV2SandboxProvider.destroy")(function* (
    request: SandboxDestroyRequest,
  ): Effect.fn.Return<
    SandboxDestroyResponse,
    SandboxProvider.SandboxNotFoundError | SandboxProvider.SandboxProvisionError
  > {
    const mapError = mapProvisionError("destroy", request.environmentId, request.ref.externalId);
    const { client, runtimeContext } = yield* pool
      .resolve(request.ref.providerInstanceId)
      .pipe(Effect.mapError(mapError));
    yield* client
      .delete(request.ref.externalId)
      .pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError(mapError),
      );
    return {
      environmentId: request.environmentId,
      ref: request.ref,
      destroyed: true,
    };
  });

  return {
    providerKind: DAYTONA_V2_PROVIDER_KIND,
    capabilities: DAYTONA_V2_CAPABILITIES,
    create,
    wake,
    pause,
    status,
    destroy,
  };
});

export const layer = Layer.effect(
  SandboxProvider.SandboxProvider,
  Effect.map(makeAdapter, (adapter) => SandboxProvider.makeDispatcher([adapter])),
);
