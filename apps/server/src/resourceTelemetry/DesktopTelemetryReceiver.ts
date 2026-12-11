// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as NodeStream from "@effect/platform-node/NodeStream";
import {
  DesktopHostTelemetryMessage,
  type DesktopHostTelemetryMessage as DesktopHostTelemetryMessageValue,
  type DesktopHostTelemetrySnapshot,
  type DesktopShellEnvironmentSnapshot,
  DesktopTelemetryControlMessage,
  type DesktopUpdateChannel,
  type DesktopUpdateStatusReport,
  type ResourceTelemetrySourceStatus,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { applyShellEnvironment } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";

import { eventVersion as messageVersion } from "./NativeTelemetryClient.ts";
import * as ServerConfig from "../config.ts";
import { notifyDesktopLauncherPipeClosed, setDesktopLauncherPipeActive } from "../launcherWatch.ts";
import * as EventLoopMonitor from "../observability/EventLoopMonitor.ts";
import * as HostResources from "./HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";

const INITIAL_SAMPLE_DEADLINE_MS = 90_000;
const MIN_SNAPSHOT_STALE_AFTER_MS = 90_000;
const STALE_GRACE_MS = 30_000;
const DEFAULT_HOST_POWER_ACTIVE_INTERVAL_MS = 30_000;
const DEFAULT_HOST_POWER_IDLE_INTERVAL_MS = 120_000;

export class DesktopTelemetryDescriptorUnavailable extends Schema.TaggedError<DesktopTelemetryDescriptorUnavailable>()(
  "DesktopTelemetryDescriptorUnavailable",
  {
    mode: Schema.String,
  },
) {
  override get message(): string {
    return `Desktop telemetry descriptor is unavailable in '${this.mode}' mode.`;
  }
}

export class DesktopTelemetryProtocolMismatch extends Schema.TaggedError<DesktopTelemetryProtocolMismatch>()(
  "DesktopTelemetryProtocolMismatch",
  {
    expectedVersion: Schema.Number,
    receivedVersion: Schema.Number,
  },
) {
  override get message(): string {
    return `Desktop telemetry protocol ${this.receivedVersion} is incompatible with expected protocol ${this.expectedVersion}.`;
  }
}

export class DesktopTelemetryDecodeFailed extends Schema.TaggedError<DesktopTelemetryDecodeFailed>()(
  "DesktopTelemetryDecodeFailed",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to decode desktop telemetry.";
  }
}

export class DesktopTelemetryStreamFailed extends Schema.TaggedError<DesktopTelemetryStreamFailed>()(
  "DesktopTelemetryStreamFailed",
  {
    fd: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop telemetry stream on fd ${this.fd} failed.`;
  }
}

export class DesktopTelemetryStreamClosed extends Schema.TaggedError<DesktopTelemetryStreamClosed>()(
  "DesktopTelemetryStreamClosed",
  {
    fd: Schema.Number,
  },
) {
  override get message(): string {
    return `Desktop telemetry stream on fd ${this.fd} closed.`;
  }
}

export class DesktopTelemetryStale extends Schema.TaggedError<DesktopTelemetryStale>()(
  "DesktopTelemetryStale",
  {
    fd: Schema.Number,
    staleAfterMs: Schema.Number,
  },
) {
  override get message(): string {
    return `Desktop telemetry on fd ${this.fd} has not updated for ${this.staleAfterMs}ms.`;
  }
}

export type DesktopTelemetryReceiverError =
  | DesktopTelemetryDescriptorUnavailable
  | DesktopTelemetryProtocolMismatch
  | DesktopTelemetryDecodeFailed
  | DesktopTelemetryStreamFailed
  | DesktopTelemetryStreamClosed;

export class DesktopTelemetryControlFailed extends Schema.TaggedError<DesktopTelemetryControlFailed>()(
  "DesktopTelemetryControlFailed",
  {
    fd: Schema.Number,
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop telemetry control '${this.operation}' failed on fd ${this.fd}.`;
  }
}

export class DesktopTelemetryControlStalled extends Schema.TaggedError<DesktopTelemetryControlStalled>()(
  "DesktopTelemetryControlStalled",
  {
    fd: Schema.Number,
    remainingBytes: Schema.Number,
  },
) {
  override get message(): string {
    return `Desktop telemetry control stalled on fd ${this.fd} with ${this.remainingBytes} bytes remaining.`;
  }
}

export type DesktopTelemetryControlError =
  | DesktopTelemetryControlFailed
  | DesktopTelemetryControlStalled;

export interface DesktopTelemetryReceiverHealth {
  readonly status: ResourceTelemetrySourceStatus;
  readonly lastSampleAt: Option.Option<DateTime.Utc>;
  readonly lastError: Option.Option<string>;
}

/** Moves the desktop app to `channel` and installs only `targetVersion`. */
export interface DesktopTrackSwitch {
  readonly channel: DesktopUpdateChannel;
  readonly targetVersion: string;
}

export class DesktopTelemetryReceiver extends Context.Service<
  DesktopTelemetryReceiver,
  {
    readonly latest: Effect.Effect<Option.Option<DesktopHostTelemetrySnapshot>>;
    readonly changes: Stream.Stream<DesktopHostTelemetrySnapshot>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: Option.Option<DesktopHostTelemetrySnapshot>;
        readonly changes: Stream.Stream<DesktopHostTelemetrySnapshot>;
      },
      never,
      Scope.Scope
    >;
    /** Emits when a desktop shell environment changes this process's PATH; replays the last one. */
    readonly pathChanges: Stream.Stream<void>;
    readonly health: Effect.Effect<DesktopTelemetryReceiverHealth>;
    readonly subscribeHealth: Effect.Effect<
      {
        readonly latest: DesktopTelemetryReceiverHealth;
        readonly changes: Stream.Stream<DesktopTelemetryReceiverHealth>;
      },
      never,
      Scope.Scope
    >;
    readonly setDiagnosticsDemand: (
      enabled: boolean,
    ) => Effect.Effect<void, DesktopTelemetryControlError>;
    /** Tells the desktop parent that the server accepts requests, so it can skip readiness polling. */
    readonly announceServerReady: Effect.Effect<void, DesktopTelemetryControlError>;
    readonly requestDesktopUpdate: (
      requestId: string,
      trackSwitch?: DesktopTrackSwitch,
    ) => Effect.Effect<void, DesktopTelemetryControlError>;
    readonly commitDesktopUpdate: (
      requestId: string,
    ) => Effect.Effect<void, DesktopTelemetryControlError>;
    readonly cancelDesktopUpdate: (
      requestId: string,
    ) => Effect.Effect<void, DesktopTelemetryControlError>;
    /** False when no desktop app hosts this server, so nothing was asked to reveal the item. */
    readonly revealItemInFolder: (
      path: string,
    ) => Effect.Effect<boolean, DesktopTelemetryControlError>;
    readonly desktopUpdates: Effect.Effect<
      {
        readonly latest: Option.Option<DesktopUpdateStatusReport>;
        readonly changes: Stream.Stream<DesktopUpdateStatusReport>;
      },
      never,
      Scope.Scope
    >;
  }
>()("t3/resourceTelemetry/DesktopTelemetryReceiver") {}

class DesktopShellCertificatesUpdateFailed extends Schema.TaggedError<DesktopShellCertificatesUpdateFailed>()(
  "DesktopShellCertificatesUpdateFailed",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to update desktop shell TLS certificates.";
  }
}

export function makeApplyDesktopShellEnvironmentSnapshot(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  let baseCertificates: Array<string> | undefined;
  return Effect.fn("resourceTelemetry.desktopTelemetryReceiver.applyShellEnvironment")(function* (
    message: DesktopShellEnvironmentSnapshot,
  ) {
    if (message.platform !== platform) return;
    // Node's first default-CA enumeration consults process.env, so capture it before the patch.
    if (message.environment.NODE_EXTRA_CA_CERTS !== undefined && baseCertificates === undefined) {
      // Remove only the startup extras, preserving duplicates from bundled or system trust.
      const extras = [...NodeTls.getCACertificates("extra")];
      baseCertificates = NodeTls.getCACertificates("default").filter((certificate) => {
        const index = extras.indexOf(certificate);
        if (index === -1) return true;
        extras.splice(index, 1);
        return false;
      });
    }
    applyShellEnvironment(environment, message.environment, platform);
    if (message.environment.NODE_EXTRA_CA_CERTS !== undefined) {
      yield* Effect.gen(function* () {
        const certificates = baseCertificates;
        // --use-openssl-ca roots are not enumerable; replacing the list would discard them.
        if (certificates === undefined || certificates.length === 0) {
          yield* Effect.logWarning(
            "Preserving non-enumerable TLS trust. Restart to apply updated desktop shell certificates.",
          );
          return;
        }
        const fs = yield* FileSystem.FileSystem;
        const file = message.environment.NODE_EXTRA_CA_CERTS;
        const bundle = file ? yield* fs.readFileString(file) : undefined;
        yield* Effect.try({
          try: () => {
            const extras =
              bundle?.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
            if (bundle?.trim() && extras.length === 0) {
              throw new Error("No PEM certificates found.");
            }
            NodeTls.setDefaultCACertificates([...certificates, ...extras]);
          },
          catch: (cause) => new DesktopShellCertificatesUpdateFailed({ cause }),
        });
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to update desktop shell TLS certificates.", Cause.fail(cause)),
        ),
      );
    }
    if (message.discovered) delete environment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
  });
}

const decodeMessage = Schema.decodeUnknownEffect(DesktopHostTelemetryMessage);
const encodeControlMessage = Schema.encodeEffect(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);
const isDescriptorUnavailable = Schema.is(DesktopTelemetryDescriptorUnavailable);
const isProtocolMismatch = Schema.is(DesktopTelemetryProtocolMismatch);
const isDecodeFailed = Schema.is(DesktopTelemetryDecodeFailed);
const isStreamFailed = Schema.is(DesktopTelemetryStreamFailed);

function isDesktopTelemetryContactStale(
  lastContactAtMs: Option.Option<number>,
  nowMs: number,
): boolean {
  return Option.exists(
    lastContactAtMs,
    (lastContact) => nowMs - lastContact >= INITIAL_SAMPLE_DEADLINE_MS,
  );
}

function resolveDesktopTelemetrySnapshotStaleAfterMs(
  activeIntervalMs: number,
  idleIntervalMs: number,
): number {
  return Math.max(
    MIN_SNAPSHOT_STALE_AFTER_MS,
    Math.max(activeIntervalMs, idleIntervalMs) + STALE_GRACE_MS,
  );
}

function initialDesktopTelemetryContactAt(
  desktopTelemetryFd: number | undefined,
  nowMs: number,
): Option.Option<number> {
  return desktopTelemetryFd === undefined ? Option.none() : Option.some(nowMs);
}

const recordDesktopTelemetrySampleHealth = Effect.fn(
  "resourceTelemetry.desktopTelemetryReceiver.recordSampleHealth",
)(function* (
  health: Ref.Ref<DesktopTelemetryReceiverHealth>,
  healthChanges: PubSub.PubSub<DesktopTelemetryReceiverHealth>,
  sampledAt: DateTime.Utc,
) {
  const next: DesktopTelemetryReceiverHealth = {
    status: "healthy",
    lastSampleAt: Option.some(sampledAt),
    lastError: Option.none(),
  };
  yield* Ref.set(health, next);
  yield* PubSub.publish(healthChanges, next);
});

function normalizeReceiverError(error: unknown): DesktopTelemetryReceiverError {
  if (
    isDescriptorUnavailable(error) ||
    isProtocolMismatch(error) ||
    isDecodeFailed(error) ||
    isStreamFailed(error)
  ) {
    return error;
  }
  return new DesktopTelemetryDecodeFailed({ cause: error });
}

export const writeAllToFileDescriptor = Effect.fn(
  "resourceTelemetry.desktopTelemetryReceiver.writeAllToFileDescriptor",
)(function* (fd: number, payload: Buffer) {
  let offset = 0;
  while (offset < payload.byteLength) {
    const written = yield* Effect.callback<number, DesktopTelemetryControlFailed>(
      (resume, signal) => {
        if (signal.aborted) return;
        try {
          NodeFS.write(
            fd,
            payload,
            offset,
            payload.byteLength - offset,
            null,
            (error, bytesWritten) => {
              if (error) {
                resume(
                  Effect.fail(
                    new DesktopTelemetryControlFailed({
                      fd,
                      operation: "write",
                      cause: error,
                    }),
                  ),
                );
                return;
              }
              resume(Effect.succeed(bytesWritten));
            },
          );
        } catch (cause) {
          resume(
            Effect.fail(
              new DesktopTelemetryControlFailed({
                fd,
                operation: "write",
                cause,
              }),
            ),
          );
        }
      },
    );
    yield* requireDesktopTelemetryWriteProgress(fd, payload.byteLength - offset, written);
    offset += written;
  }
});

function requireDesktopTelemetryWriteProgress(
  fd: number,
  remainingBytes: number,
  written: number,
): Effect.Effect<void, DesktopTelemetryControlStalled> {
  return written > 0
    ? Effect.void
    : Effect.fail(new DesktopTelemetryControlStalled({ fd, remainingBytes }));
}

export const makeDesktopShellEnvironmentUpdates = Effect.fn(
  "DesktopTelemetryReceiver.makeDesktopShellEnvironmentUpdates",
)(function* (environment: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const applyShellEnvironment = makeApplyDesktopShellEnvironmentSnapshot(environment, platform);
  // Replayed, because the provider watcher may subscribe after the snapshot arrived.
  const pathChanges = yield* Effect.acquireRelease(
    PubSub.sliding<void>({ capacity: 1, replay: 1 }),
    PubSub.shutdown,
  );
  const readPath = () => environment.PATH ?? environment.Path;
  // Untraced: applyShellEnvironment already carries this operation's span.
  const apply = Effect.fnUntraced(function* (message: DesktopShellEnvironmentSnapshot) {
    const before = readPath();
    yield* applyShellEnvironment(message);
    if (readPath() !== before) yield* PubSub.publish(pathChanges, undefined);
  });
  return { apply, pathChanges: Stream.fromPubSub(pathChanges) };
});

/** @public */
export const make = Effect.fn("resourceTelemetry.desktopTelemetryReceiver.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const shellEnvironment = yield* makeDesktopShellEnvironmentUpdates(environment, platform);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const latest = yield* Ref.make(Option.none<DesktopHostTelemetrySnapshot>());
  const receiverStartedAt = yield* DateTime.now;
  const lastContactAtMs = yield* Ref.make(
    initialDesktopTelemetryContactAt(
      config.desktopTelemetryFd,
      DateTime.toEpochMillis(receiverStartedAt),
    ),
  );
  const snapshotStaleAfterMs = yield* Ref.make(
    resolveDesktopTelemetrySnapshotStaleAfterMs(
      DEFAULT_HOST_POWER_ACTIVE_INTERVAL_MS,
      DEFAULT_HOST_POWER_IDLE_INTERVAL_MS,
    ),
  );
  const changes = yield* PubSub.sliding<DesktopHostTelemetrySnapshot>(8);
  const healthChanges = yield* PubSub.sliding<DesktopTelemetryReceiverHealth>(4);
  const latestUpdateReport = yield* Ref.make(Option.none<DesktopUpdateStatusReport>());
  const updateReportChanges = yield* PubSub.sliding<DesktopUpdateStatusReport>(16);
  const controlMutex = yield* Semaphore.make(1);
  const snapshotMutex = yield* Semaphore.make(1);
  const diagnosticsDemandRef = yield* Ref.make(false);
  const staleReset = yield* Queue.sliding<void>(1);
  const firstSampleReceived = yield* Deferred.make<void>();
  const streamEnded = yield* Deferred.make<void>();
  const hostPressureActivity = yield* HostResources.HostPressureActivity;
  const demandSourceId = "desktop-telemetry-receiver";
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      EventLoopMonitor.setDiagnosticsDemand(demandSourceId, false);
      hostPressureActivity?.setDiagnosticsDemand(false);
    }),
  );
  const health = yield* Ref.make<DesktopTelemetryReceiverHealth>({
    status: config.desktopTelemetryFd === undefined ? "unavailable" : "starting",
    lastSampleAt: Option.none(),
    lastError:
      config.desktopTelemetryFd === undefined
        ? Option.some(
            new DesktopTelemetryDescriptorUnavailable({
              mode: config.mode,
            }).message,
          )
        : Option.none(),
  });
  const updateHealth = (
    update: (current: DesktopTelemetryReceiverHealth) => DesktopTelemetryReceiverHealth,
  ) =>
    Ref.modify(health, (current) => {
      const next = update(current);
      return [next, next];
    }).pipe(
      Effect.flatMap((next) => PubSub.publish(healthChanges, next)),
      Effect.asVoid,
    );
  const updateSampleHealth = (sampledAt: DateTime.Utc) =>
    recordDesktopTelemetrySampleHealth(health, healthChanges, sampledAt);

  const sendControlMessage = (message: DesktopTelemetryControlMessage) =>
    controlMutex.withPermits(1)(
      Effect.gen(function* () {
        const fd = config.desktopTelemetryControlFd;
        if (fd === undefined) return;
        const encoded = yield* encodeControlMessage(message).pipe(
          Effect.mapError(
            (cause) =>
              new DesktopTelemetryControlFailed({
                fd,
                operation: "encode",
                cause,
              }),
          ),
        );
        yield* writeAllToFileDescriptor(fd, Buffer.from(`${encoded}\n`)).pipe(
          Effect.tapError((error) =>
            updateHealth((current) => ({
              ...current,
              status: "degraded",
              lastError: Option.some(error.message),
            })),
          ),
        );
      }),
    );
  const setDiagnosticsDemand: DesktopTelemetryReceiver["Service"]["setDiagnosticsDemand"] = (
    enabled,
  ) =>
    Ref.set(diagnosticsDemandRef, enabled).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          EventLoopMonitor.setDiagnosticsDemand(demandSourceId, enabled);
          hostPressureActivity?.setDiagnosticsDemand(enabled);
          Queue.offerUnsafe(staleReset, undefined);
        }),
      ),
      Effect.andThen(
        sendControlMessage({
          version: 1,
          type: "setDiagnosticsDemand",
          enabled,
        }),
      ),
    );

  const sendHostPowerIntervals = (
    settings: Parameters<typeof resolveServerBackgroundActivitySettings>[0],
  ) => {
    const resolved = resolveServerBackgroundActivitySettings(settings);
    const activeIntervalMs = Math.max(
      1,
      Math.round(Duration.toMillis(resolved.hostPowerMonitorActiveInterval)),
    );
    const idleIntervalMs = Math.max(
      1,
      Math.round(Duration.toMillis(resolved.hostPowerMonitorIdleInterval)),
    );
    return sendControlMessage({
      version: 1,
      type: "setHostPowerIntervals",
      activeIntervalMs,
      idleIntervalMs,
    }).pipe(
      Effect.andThen(
        Ref.set(
          snapshotStaleAfterMs,
          resolveDesktopTelemetrySnapshotStaleAfterMs(activeIntervalMs, idleIntervalMs),
        ),
      ),
    );
  };
  if (config.desktopTelemetryControlFd !== undefined) {
    const settingsChanges = yield* serverSettings.subscribeChanges;
    const settings = yield* serverSettings.getSettings;
    yield* sendHostPowerIntervals(settings).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to configure desktop host-power intervals", {
          cause: String(cause),
        }),
      ),
    );
    yield* settingsChanges.pipe(
      Stream.runForEach((settings) =>
        sendHostPowerIntervals(settings).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to update desktop host-power intervals", {
              cause: String(cause),
            }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }

  if (config.desktopTelemetryFd !== undefined) {
    const fd = config.desktopTelemetryFd;
    let pipeMarkedClosed = false;
    const markPipeClosed = () => {
      if (pipeMarkedClosed) return;
      pipeMarkedClosed = true;
      setDesktopLauncherPipeActive(false);
    };
    // The parent waits before closing; use cancellable socket reads so filesystem reads cannot block exit.
    const readable = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const socket = new NodeNet.Socket({ fd, readable: true, writable: false });
          setDesktopLauncherPipeActive(true);
          return socket;
        },
        catch: (cause) => new DesktopTelemetryStreamFailed({ fd, cause }),
      }),
      (stream) =>
        Effect.sync(() => {
          markPipeClosed();
          stream.destroy();
        }),
    );

    const messages: Stream.Stream<DesktopHostTelemetryMessageValue, DesktopTelemetryReceiverError> =
      NodeStream.fromReadable<Uint8Array, DesktopTelemetryStreamFailed>({
        evaluate: () => readable,
        closeOnDone: true,
        onError: (cause) => new DesktopTelemetryStreamFailed({ fd, cause }),
      }).pipe(
        Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
        Stream.mapEffect(
          (
            value,
          ): Effect.Effect<
            DesktopHostTelemetryMessageValue,
            DesktopTelemetryProtocolMismatch | DesktopTelemetryDecodeFailed
          > => {
            const version = messageVersion(value);
            if (version !== undefined && version !== 1) {
              return Effect.fail(
                new DesktopTelemetryProtocolMismatch({
                  expectedVersion: 1,
                  receivedVersion: version,
                }),
              );
            }
            return decodeMessage(value).pipe(
              Effect.mapError((cause) => new DesktopTelemetryDecodeFailed({ cause })),
            );
          },
        ),
        Stream.mapError(normalizeReceiverError),
      );

    yield* messages.pipe(
      Stream.runForEach((message) => {
        const recordContact = DateTime.now.pipe(
          Effect.flatMap((now) =>
            Ref.set(lastContactAtMs, Option.some(DateTime.toEpochMillis(now))),
          ),
        );
        if (message.type === "desktopTelemetryHello") {
          return recordContact.pipe(
            Effect.andThen(
              updateHealth((current): DesktopTelemetryReceiverHealth => ({
                ...current,
                status: "healthy",
                lastError: Option.none(),
              })),
            ),
          );
        }

        if (message.type === "shellEnvironment") {
          return recordContact.pipe(Effect.andThen(shellEnvironment.apply(message)));
        }

        if (message.type === "desktopUpdateStatus") {
          return recordContact.pipe(
            Effect.andThen(Ref.set(latestUpdateReport, Option.some(message))),
            Effect.andThen(PubSub.publish(updateReportChanges, message)),
            Effect.asVoid,
          );
        }

        const sampledAt = DateTime.makeUnsafe(message.sampledAtUnixMs);
        return snapshotMutex.withPermits(1)(
          recordContact.pipe(
            Effect.andThen(Ref.set(latest, Option.some(message))),
            Effect.andThen(updateSampleHealth(sampledAt)),
            Effect.andThen(Deferred.succeed(firstSampleReceived, undefined)),
            Effect.andThen(Queue.offer(staleReset, undefined)),
            Effect.andThen(PubSub.publish(changes, message)),
            Effect.asVoid,
          ),
        );
      }),
      Effect.andThen(
        updateHealth((current): DesktopTelemetryReceiverHealth => ({
          ...current,
          status: "stopped",
          lastError: Option.some(new DesktopTelemetryStreamClosed({ fd }).message),
        })),
      ),
      Effect.catch((error) =>
        updateHealth((current): DesktopTelemetryReceiverHealth => ({
          ...current,
          status: "degraded",
          lastError: Option.some(error.message),
        })),
      ),
      Effect.ensuring(
        Deferred.succeed(streamEnded, undefined).pipe(
          Effect.andThen(
            Effect.sync(() => {
              markPipeClosed();
              notifyDesktopLauncherPipeClosed();
            }),
          ),
          Effect.asVoid,
        ),
      ),
      Effect.forkScoped,
    );

    // Replace unconditional 30s polling with a one-shot startup deadline plus a single resettable
    // staleness timer armed only while diagnostics demand expects periodic samples.
    yield* Effect.gen(function* () {
      const startupOutcome = yield* Effect.raceFirst(
        Deferred.await(firstSampleReceived).pipe(Effect.as("received" as const)),
        Deferred.await(streamEnded).pipe(Effect.as("ended" as const)),
      ).pipe(Effect.timeoutOption(Duration.millis(INITIAL_SAMPLE_DEADLINE_MS)));
      if (Option.isSome(startupOutcome) && startupOutcome.value === "ended") return;
      if (Option.isNone(startupOutcome)) {
        yield* snapshotMutex.withPermits(1)(
          Effect.gen(function* () {
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const lastContact = yield* Ref.get(lastContactAtMs);
            if (!isDesktopTelemetryContactStale(lastContact, nowMs)) return;
            const staleMessage = new DesktopTelemetryStale({
              fd,
              staleAfterMs: INITIAL_SAMPLE_DEADLINE_MS,
            }).message;
            const changed = yield* Ref.modify(health, (current) => {
              if (
                current.status === "stopped" ||
                Option.isSome(current.lastSampleAt) ||
                (current.status === "degraded" && Option.contains(current.lastError, staleMessage))
              ) {
                return [Option.none<DesktopTelemetryReceiverHealth>(), current] as const;
              }
              const next: DesktopTelemetryReceiverHealth = {
                ...current,
                status: "degraded",
                lastError: Option.some(staleMessage),
              };
              return [Option.some(next), next] as const;
            });
            if (Option.isSome(changed)) {
              yield* PubSub.publish(healthChanges, changed.value);
            }
          }),
        );
      }

      while (!(yield* Deferred.isDone(streamEnded))) {
        if (!(yield* Ref.get(diagnosticsDemandRef))) {
          const outcome = yield* Effect.raceFirst(
            Deferred.await(streamEnded).pipe(Effect.as("ended" as const)),
            Queue.take(staleReset).pipe(Effect.as("reset" as const)),
          );
          if (outcome === "ended") return;
          continue;
        }
        const staleAfterMs = yield* Ref.get(snapshotStaleAfterMs);
        const outcome = yield* Effect.raceFirst(
          Deferred.await(streamEnded).pipe(Effect.as("ended" as const)),
          Queue.take(staleReset).pipe(Effect.as("reset" as const)),
        ).pipe(Effect.timeoutOption(Duration.millis(staleAfterMs)));
        if (Option.isSome(outcome)) {
          if (outcome.value === "ended") return;
          continue;
        }
        if (!(yield* Ref.get(diagnosticsDemandRef))) continue;

        yield* snapshotMutex.withPermits(1)(
          Effect.gen(function* () {
            const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
            const currentStaleAfterMs = yield* Ref.get(snapshotStaleAfterMs);
            const staleSnapshot = yield* Ref.modify(latest, (current) => {
              if (
                Option.isNone(current) ||
                current.value.power.stale ||
                nowMs - current.value.sampledAtUnixMs < currentStaleAfterMs
              ) {
                return [Option.none<DesktopHostTelemetrySnapshot>(), current] as const;
              }
              const stale: DesktopHostTelemetrySnapshot = {
                ...current.value,
                power: { ...current.value.power, stale: true },
              };
              return [Option.some(stale), Option.some(stale)] as const;
            });
            if (Option.isNone(staleSnapshot)) return;
            yield* updateHealth((currentHealth) => ({
              ...currentHealth,
              status: currentHealth.status === "stopped" ? "stopped" : "degraded",
              lastError:
                currentHealth.status === "stopped"
                  ? currentHealth.lastError
                  : Option.some(
                      new DesktopTelemetryStale({
                        fd,
                        staleAfterMs: currentStaleAfterMs,
                      }).message,
                    ),
            }));
            yield* PubSub.publish(changes, staleSnapshot.value);
          }),
        );
        const afterStale = yield* Effect.raceFirst(
          Deferred.await(streamEnded).pipe(Effect.as("ended" as const)),
          Queue.take(staleReset).pipe(Effect.as("reset" as const)),
        );
        if (afterStale === "ended") return;
      }
    }).pipe(Effect.forkScoped);
  }

  return DesktopTelemetryReceiver.of({
    latest: Ref.get(latest),
    changes: Stream.fromPubSub(changes),
    pathChanges: shellEnvironment.pathChanges,
    subscribe: snapshotMutex.withPermits(1)(
      Effect.gen(function* () {
        const initial = yield* Ref.get(latest);
        const subscription = yield* PubSub.subscribe(changes);
        return {
          latest: initial,
          changes: Stream.fromSubscription(subscription),
        };
      }),
    ),
    health: Ref.get(health),
    subscribeHealth: subscribeBeforeSnapshotWithoutMutex(healthChanges, Ref.get(health)),
    setDiagnosticsDemand,
    announceServerReady: sendControlMessage({ version: 1, type: "serverReady" }).pipe(
      Effect.withSpan("DesktopTelemetryReceiver.announceServerReady"),
    ),
    requestDesktopUpdate: Effect.fn("DesktopTelemetryReceiver.requestDesktopUpdate")(
      function (requestId, trackSwitch) {
        return sendControlMessage({
          version: 1,
          type: "requestDesktopUpdate",
          requestId,
          ...trackSwitch,
        });
      },
    ),
    commitDesktopUpdate: Effect.fn("DesktopTelemetryReceiver.commitDesktopUpdate")(
      function (requestId) {
        return sendControlMessage({ version: 1, type: "commitDesktopUpdate", requestId });
      },
    ),
    cancelDesktopUpdate: Effect.fn("DesktopTelemetryReceiver.cancelDesktopUpdate")(
      function (requestId) {
        return sendControlMessage({ version: 1, type: "cancelDesktopUpdate", requestId });
      },
    ),
    revealItemInFolder: Effect.fn("DesktopTelemetryReceiver.revealItemInFolder")(function* (path) {
      if (config.desktopTelemetryControlFd === undefined) return false;
      yield* sendControlMessage({ version: 1, type: "revealItemInFolder", path });
      return true;
    }),
    desktopUpdates: Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(updateReportChanges);
      const initial = yield* Ref.get(latestUpdateReport);
      return {
        latest: initial,
        changes: Stream.fromSubscription(subscription),
      };
    }),
  });
});

export const layer = Layer.effect(DesktopTelemetryReceiver, make());

export const layerTest = (
  overrides: Partial<DesktopTelemetryReceiver["Service"]> = {},
): Layer.Layer<DesktopTelemetryReceiver> => {
  const latest = overrides.latest ?? Effect.succeedNone;
  const changes = overrides.changes ?? Stream.empty;
  const health =
    overrides.health ??
    Effect.succeed({
      status: "unavailable" as const,
      lastSampleAt: Option.none<DateTime.Utc>(),
      lastError: Option.some("Desktop telemetry test implementation is unavailable."),
    });
  return Layer.succeed(
    DesktopTelemetryReceiver,
    DesktopTelemetryReceiver.of({
      latest,
      changes,
      pathChanges: overrides.pathChanges ?? Stream.empty,
      subscribe:
        overrides.subscribe ??
        latest.pipe(
          Effect.map((initial) => ({
            latest: initial,
            changes,
          })),
        ),
      health,
      subscribeHealth:
        overrides.subscribeHealth ??
        health.pipe(
          Effect.map((initial) => ({
            latest: initial,
            changes: Stream.empty,
          })),
        ),
      setDiagnosticsDemand: Effect.fn("DesktopTelemetryReceiver.setDiagnosticsDemand")(function () {
        return Effect.void;
      }),
      announceServerReady: Effect.void,
      requestDesktopUpdate: Effect.fn("DesktopTelemetryReceiver.requestDesktopUpdate")(function () {
        return Effect.void;
      }),
      commitDesktopUpdate: Effect.fn("DesktopTelemetryReceiver.commitDesktopUpdate")(function () {
        return Effect.void;
      }),
      cancelDesktopUpdate: Effect.fn("DesktopTelemetryReceiver.cancelDesktopUpdate")(function () {
        return Effect.void;
      }),
      revealItemInFolder: Effect.fn("DesktopTelemetryReceiver.revealItemInFolder")(function () {
        return Effect.succeed(false);
      }),
      desktopUpdates:
        overrides.desktopUpdates ??
        Effect.succeed({
          latest: Option.none<DesktopUpdateStatusReport>(),
          changes: Stream.empty,
        }),
      ...overrides,
    }),
  );
};
