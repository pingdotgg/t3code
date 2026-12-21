/**
 * Events go straight to the Cue PostHog project. Each event carries a
 * uuid, so PostHog can tell a retried copy from a new event.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCiEnvironment, isDoNotTrackSet } from "@t3tools/shared/otelEnvironment";
import { resolveCueBuildKind, type CueBuildKind } from "@t3tools/shared/cueIdentity";
import type { ClientOs, TelemetryPreference } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { getTelemetryIdentity, type TelemetryOwner } from "./Identify.ts";
import * as TelemetryOptOut from "./TelemetryOptOut.ts";
import * as UncleanExit from "./UncleanExit.ts";

interface BufferedAnalyticsEvent {
  readonly uuid: string;
  readonly event: string;
  readonly properties?: Readonly<Record<string, unknown>>;
  readonly capturedAt: string;
  readonly isInternal: boolean;
  /** Set for an event that belongs to an earlier session, such as a crash it could not send. */
  readonly sessionId?: string;
  /** Sent under its own id, without the install id, so it links to nothing else. */
  readonly anonymous?: true;
}

export interface RecordOptions {
  readonly sessionId?: string;
  readonly capturedAtMs?: number;
  /** A fixed id makes PostHog keep one copy of an event sent more than once. */
  readonly uuid?: string;
  readonly anonymous?: boolean;
}

interface DeliveryState {
  readonly failedBatch: ReadonlyArray<BufferedAnalyticsEvent>;
  readonly batchAttempts: number;
  readonly firstFailedAt: number;
  readonly failures: number;
  readonly retryAt: number;
}

// Retry delays shorter than this still wait for the next background check.
const FLUSH_INTERVAL_MS = 1_000;
// A hung send would hold the flush lock for the next background flush.
const SEND_TIMEOUT = "10 seconds";
// Quit and restart wait for this flush; events it cannot send in time are dropped.
const SHUTDOWN_FLUSH_TIMEOUT = "1 second";
// A failed batch is tried again until it has failed for this long. Ingest answers 503 when it
// cannot store a batch, and a broken Cloudflare location can take about 5 minutes to fail over.
// The waiting batch holds newer events back; `maxBufferedEvents` bounds them meanwhile.
const MAX_BATCH_RETRY_MS = 30 * 60_000;
const RETRY_BASE_DELAY_MS = 2_000;
// Clients can report any number of owner ids; past this many per observer, new ones
// are not sent. Each observer has its own cap, so client reports never crowd out the
// server's own.
const MAX_RECORDED_OWNERS = 1_000;
const RETRY_MAX_DELAY_MS = 300_000;
// These statuses reject the batch itself; unlike 408/429, retrying cannot help.
const REJECTED_BATCH_STATUSES = new Set([400, 401, 413]);

/** `random` is in [0, 1). */
function retryDelayMs(failures: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failures - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

/**
 * For an answer sent with analytics off. PostHog fills `$ip` from the request unless the
 * event carries a non-empty one (`sanitizeEvent` in PostHog's ingestion), so this is the
 * value PostHog writes for its own server-side events; `$geoip_disable` skips the location.
 */
const ANONYMOUS_EVENT_PROPERTIES = {
  $process_person_profile: false,
  $ip: "127.0.0.1",
  $geoip_disable: true,
} as const;

const DesktopBuildKindConfig = Config.Literals(
  ["dev", "localtest", "rc", "nightly", "stable"],
  "T3CODE_DESKTOP_BUILD_KIND",
).pipe(Config.option);

/** The kind of build this server belongs to, as its events report it. */
export const serverBuildKind = Effect.gen(function* () {
  const { mode } = yield* ServerConfig.ServerConfig;
  // The desktop app knows whether it is packaged; other servers classify themselves.
  const desktopBuildKind = mode === "desktop" ? yield* DesktopBuildKindConfig : Option.none();
  return Option.getOrElse(desktopBuildKind, (): CueBuildKind =>
    resolveCueBuildKind({
      packaged: typeof __T3CODE_BUILD_CHANNEL__ !== "undefined",
      version: packageJson.version,
    }),
  );
});

const TelemetryEnvConfig = Config.all({
  ingestKey: Config.String("T3CODE_POSTHOG_KEY").pipe(
    Config.orElse(() => Config.String("T3CODE_TELEMETRY_KEY")),
    Config.withDefault(""),
  ),
  ingestHost: Config.String("T3CODE_POSTHOG_HOST").pipe(
    Config.orElse(() => Config.String("T3CODE_TELEMETRY_HOST")),
    Config.withDefault("https://us.i.posthog.com"),
  ),
  enabled: Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(Config.option),
  flushBatchSize: Config.Number("T3CODE_TELEMETRY_FLUSH_BATCH_SIZE").pipe(Config.withDefault(20)),
  maxBufferedEvents: Config.Number("T3CODE_TELEMETRY_MAX_BUFFERED_EVENTS").pipe(
    Config.withDefault(1_000),
  ),
  wslDistroName: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
  // Set by the desktop app for its primary backend.
  desktopVersion: Config.String("T3CODE_DESKTOP_VERSION").pipe(Config.option),
  releaseChannel: Config.String("T3CODE_DESKTOP_RELEASE_CHANNEL").pipe(Config.option),
  desktopStartup: Config.Literals(["launch", "restart"], "T3CODE_DESKTOP_STARTUP").pipe(
    Config.option,
  ),
  desktopSessionId: Config.String("T3CODE_DESKTOP_SESSION_ID").pipe(Config.option),
});

// Only bundles define it, so a server run from source is a dev build.
declare const __T3CODE_BUILD_CHANNEL__: string | undefined;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TelemetryMilestone =
  | "app.first_thread_created"
  | "app.first_message_sent"
  | "app.first_turn_completed"
  | "app.first_task_created"
  | "app.first_agent_created"
  | "app.first_agent_run"
  | "app.first_automation_created"
  | "app.first_scheduled_task_created";

// 0.0.32 wrote this marker, so installs upgraded from it never report a second first launch.
const FIRST_LAUNCH_MARKER_FILE = "telemetry-first-launch-v1";
// Marks a team or test device, so its events can be filtered out. It lives in the
// state dir, which app updates keep, and env vars do not reach Finder launches.
const INTERNAL_DEVICE_MARKER_FILE = "telemetry-internal-device";
// Created together with the first-launch claim. Installs that were first launched by an
// older build have threads already, so their next thread is not their first one.
const MILESTONES_DIR = "telemetry-milestones";

// Users name or import their own distros, so only well-known families are reported.
const WSL_DISTRO_FAMILIES = [
  ["ubuntu", "Ubuntu"],
  ["debian", "Debian"],
  ["kali", "Kali"],
  ["opensuse", "openSUSE"],
  ["suse", "SUSE"],
  ["sles", "SUSE"],
  ["oraclelinux", "OracleLinux"],
  ["almalinux", "AlmaLinux"],
  ["rockylinux", "RockyLinux"],
  ["fedora", "Fedora"],
  ["archlinux", "Arch"],
  ["alpine", "Alpine"],
  ["nixos", "NixOS"],
  ["pengwin", "Pengwin"],
  ["docker-desktop", "docker-desktop"],
] as const;

const wslDistroFamily = (distroName: string): string | undefined => {
  const name = distroName.trim().toLowerCase();
  if (name === "") return undefined;
  return WSL_DISTRO_FAMILIES.find(([prefix]) => name.startsWith(prefix))?.[1] ?? "other";
};

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** Whether the event was queued to send; false when telemetry is off. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      options?: RecordOptions,
    ) => Effect.Effect<boolean>;

    /** Records an install milestone at most once, and only for installs first launched on this build. */
    readonly recordMilestone: (
      event: TelemetryMilestone,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<void>;

    readonly flush: Effect.Effect<void>;

    /**
     * Records `install.owner_observed` for each owner of this install that the
     * server read itself or a connecting client reported. Each owner is sent once
     * per server process, so reconnects and repeated reads are free.
     */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
    /**
     * Sends one event now and says whether PostHog took it. Only for what the user chose
     * to send, so with analytics off (or `anonymous`) it still goes, carrying just
     * `properties` under a one-off id, with no IP, location or install identity.
     */
    readonly sendNow: (
      event: string,
      properties: Readonly<Record<string, unknown>>,
      options?: { readonly anonymous?: boolean },
    ) => Effect.Effect<boolean>;
    /** False when the install had opted out at startup; nothing is recorded or written then. */
    readonly enabled: boolean;
    readonly preference: Effect.Effect<TelemetryPreference>;
    /**
     * The user's own switch. Turning it off drops what is waiting to be sent and sends no
     * notice. An environment variable or managed policy that turns telemetry off wins.
     */
    readonly setUserEnabled: (
      enabled: boolean,
    ) => Effect.Effect<TelemetryPreference, PlatformError.PlatformError>;
    readonly sessionId: string | undefined;

    readonly internalDevice: Effect.Effect<boolean>;
    readonly setInternalDevice: (
      enabled: boolean,
    ) => Effect.Effect<boolean, PlatformError.PlatformError>;
  }
>()("t3/telemetry/AnalyticsService") {}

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

/** @public */
/** @public */
export const make = Effect.gen(function* () {
  const telemetryConfig = yield* TelemetryEnvConfig;
  const hostEnvironment = yield* HostProcess.Environment;
  const awaitingShellConsent = hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1";
  const enabledByDefault = !isCiEnvironment(hostEnvironment);
  const enabledAtStartup = Option.getOrElse(telemetryConfig.enabled, () => enabledByDefault);
  // A managed policy can switch analytics off over the environment, never on.
  const policyAllows =
    ManagedPolicy.deniedBy(yield* ManagedPolicy.ManagedPolicy, "telemetry") === undefined;
  const envAllowedAtStartup = enabledAtStartup && !isDoNotTrackSet(hostEnvironment);
  const shellConsentPending = Effect.sync(
    () => awaitingShellConsent && hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1",
  );
  // True once the environment turns telemetry off. The desktop starts this server from its
  // shell-env cache, so after discovery the live value wins, in either direction.
  const environmentOptOut = Effect.suspend(() => {
    if (isDoNotTrackSet(hostEnvironment)) return Effect.succeed(true);
    if (!awaitingShellConsent || hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1")
      return Effect.succeed(!enabledAtStartup);
    const preference = hostEnvironment.T3CODE_TELEMETRY_ENABLED;
    return Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(
      Config.withDefault(enabledByDefault),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: preference === undefined ? {} : { T3CODE_TELEMETRY_ENABLED: preference },
        }),
      ),
      Effect.map((enabled) => !enabled),
      Effect.orElseSucceed(() => true),
    );
  });
  const userOptOut = yield* TelemetryOptOut.load;
  let userOptedOut = userOptOut.optedOut;
  const hasIngestKey = telemetryConfig.ingestKey.trim().length > 0;
  const telemetryEnabled = Effect.suspend(() => {
    if (!hasIngestKey || !policyAllows || userOptedOut) return Effect.succeed(false);
    if (awaitingShellConsent && hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1")
      return Effect.succeed(false);
    return Effect.map(environmentOptOut, (optedOut) => !optedOut);
  });
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  // Opted-out installs never write an identity. Turning the switch back on reads the same one.
  const identityContext = yield* Effect.context<
    Effect.Services<typeof getTelemetryIdentity> | Effect.Services<typeof TelemetryOptOut.save>
  >();
  let { distinctId, installId } =
    envAllowedAtStartup && policyAllows && !userOptedOut
      ? yield* getTelemetryIdentity
      : { distinctId: null as string | null, installId: null as string | null };
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const bufferRef = yield* Ref.make<ReadonlyArray<BufferedAnalyticsEvent>>([]);
  const deliveryRef = yield* Ref.make<DeliveryState>({
    failedBatch: [],
    batchAttempts: 0,
    firstFailedAt: 0,
    failures: 0,
    retryAt: 0,
  });
  const recordedOwnersRef = yield* Ref.make<
    Readonly<Record<"server" | "client", ReadonlySet<string>>>
  >({ server: new Set(), client: new Set() });
  // The background flush and the shutdown flush must not send the same batch at once.
  const flushLock = yield* Semaphore.make(1);
  const clientType = serverConfig.mode === "desktop" ? "desktop-app" : "cli-web-client";
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const isDesktopBackend = serverConfig.mode === "desktop";
  const buildKind = yield* serverBuildKind;
  // Random per app launch (desktop) or per server start; never derived from the install.
  const desktopSessionId = isDesktopBackend
    ? Option.filter(telemetryConfig.desktopSessionId, (id) => UUID_PATTERN.test(id))
    : Option.none<string>();
  const sessionId = Option.isSome(desktopSessionId)
    ? desktopSessionId.value
    : yield* crypto.uuidV4();
  const internalDeviceMarker = path.join(serverConfig.stateDir, INTERNAL_DEVICE_MARKER_FILE);
  // Read for every event, so creating the file by hand takes effect without a restart.
  const internalDevice = fileSystem
    .exists(internalDeviceMarker)
    .pipe(Effect.catchCause(() => Effect.succeed(false)));
  const setInternalDevice: AnalyticsService["Service"]["setInternalDevice"] = (enabled) =>
    (enabled
      ? fileSystem.writeFileString(internalDeviceMarker, "1\n")
      : fileSystem.remove(internalDeviceMarker, { force: true })
    ).pipe(Effect.as(enabled));
  const wslDistro = Option.getOrUndefined(
    Option.flatMapNullishOr(telemetryConfig.wslDistroName, wslDistroFamily),
  );

  const enqueueBufferedEvent = (
    uuid: string,
    event: string,
    isInternal: boolean,
    properties?: Readonly<Record<string, unknown>>,
    options?: RecordOptions,
  ) =>
    Effect.flatMap(DateTime.now, (now) =>
      Ref.modify(bufferRef, (current) => {
        const capturedAt =
          options?.capturedAtMs === undefined
            ? undefined
            : DateTime.make(options.capturedAtMs).pipe(Option.getOrUndefined);
        const earlierSessionId =
          options?.sessionId !== undefined && UUID_PATTERN.test(options.sessionId)
            ? options.sessionId
            : undefined;
        const appended = [
          ...current,
          {
            uuid,
            event,
            ...(properties ? { properties } : {}),
            capturedAt: DateTime.formatIso(capturedAt ?? now),
            isInternal,
            ...(earlierSessionId === undefined ? {} : { sessionId: earlierSessionId }),
            ...(options?.anonymous === true ? { anonymous: true as const } : {}),
          } satisfies BufferedAnalyticsEvent,
        ];

        const next =
          appended.length > telemetryConfig.maxBufferedEvents
            ? appended.slice(appended.length - telemetryConfig.maxBufferedEvents)
            : appended;

        return [
          {
            size: next.length,
            dropped: next.length !== appended.length,
          } as const,
          next,
        ] as const;
      }),
    );

  const sendBatch = Effect.fn("AnalyticsService.sendBatch")(function* (
    events: ReadonlyArray<BufferedAnalyticsEvent>,
  ) {
    const sendAs = distinctId;
    if (!(yield* telemetryEnabled) || !sendAs) return;

    const payload = {
      api_key: telemetryConfig.ingestKey,
      batch: events.map((event) => ({
        uuid: event.uuid,
        event: event.event,
        distinct_id: event.anonymous ? event.uuid : sendAs,
        properties: event.anonymous
          ? {
              ...event.properties,
              $process_person_profile: false,
              t3CodeVersion: packageJson.version,
              telemetryChannel: ServerConfig.telemetryChannel,
            }
          : {
              ...event.properties,
              ...(installId === null ? {} : { installId }),
              $process_person_profile: false,
              platform: hostPlatform,
              wsl: wslDistro,
              arch: hostArchitecture,
              t3CodeVersion: packageJson.version,
              telemetryChannel: ServerConfig.telemetryChannel,
              clientType,
              serverOs: serverOsFromNodePlatform(hostPlatform),
              serverArch: hostArchitecture,
              serverWslDistro: wslDistro,
              serverAppVersion: packageJson.version,
              serverMode: serverConfig.mode,
              desktopVersion: Option.getOrUndefined(telemetryConfig.desktopVersion),
              releaseChannel: Option.getOrUndefined(telemetryConfig.releaseChannel),
              buildKind,
              isInternal: event.isInternal,
              sessionId: event.sessionId ?? sessionId,
            },
        timestamp: event.capturedAt,
      })),
    };

    yield* HttpClientRequest.post(`${telemetryConfig.ingestHost}/batch/`).pipe(
      HttpClientRequest.bodyJson(payload),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(SEND_TIMEOUT),
    );
  });

  const sendNow: AnalyticsService["Service"]["sendNow"] = Effect.fn("AnalyticsService.sendNow")(
    function* (event, properties, options) {
      if (!hasIngestKey) return false;
      const uuid = yield* crypto.uuidV7();
      const capturedAt = DateTime.formatIso(yield* DateTime.now);
      if (!options?.anonymous && distinctId !== null && (yield* telemetryEnabled)) {
        yield* sendBatch([
          { uuid, event, properties, capturedAt, isInternal: yield* internalDevice },
        ]);
        return true;
      }
      const entry = {
        uuid,
        event,
        distinct_id: yield* crypto.uuidV4(),
        properties: { ...properties, ...ANONYMOUS_EVENT_PROPERTIES },
        timestamp: capturedAt,
      };
      yield* HttpClientRequest.post(`${telemetryConfig.ingestHost}/batch/`).pipe(
        HttpClientRequest.bodyJson({ api_key: telemetryConfig.ingestKey, batch: [entry] }),
        Effect.flatMap(httpClient.execute),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.timeout(SEND_TIMEOUT),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to send an event the user chose to send", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  // An anonymous event goes out alone, or the ingest could link it to the other events by request.
  const takeBatch = Ref.modify(bufferRef, (current) => {
    const next = current.findIndex((event) => event.anonymous);
    if (next === 0) return [current.slice(0, 1), current.slice(1)] as const;
    const linked = current.slice(0, next === -1 ? current.length : next);
    const batch = linked.slice(0, telemetryConfig.flushBatchSize);
    return [batch, current.slice(batch.length)] as const;
  });

  // Back off even after dropping rejected batches so bad API keys cannot drain the queue in a tight loop.
  const flush: AnalyticsService["Service"]["flush"] = Effect.gen(function* () {
    // Hold the buffer until consent is known; sendBatch drops it then if the user opted out.
    if (yield* shellConsentPending) return;
    while (true) {
      const delivery = yield* Ref.get(deliveryRef);
      const batch = delivery.failedBatch.length > 0 ? delivery.failedBatch : yield* takeBatch;
      if (batch.length === 0) {
        return;
      }

      const sent = yield* Effect.result(sendBatch(batch));
      if (Result.isSuccess(sent)) {
        yield* Ref.set(deliveryRef, {
          failedBatch: [],
          batchAttempts: 0,
          firstFailedAt: 0,
          failures: 0,
          retryAt: 0,
        });
        continue;
      }

      const now = yield* Clock.currentTimeMillis;
      const failures = delivery.failures + 1;
      const batchAttempts = delivery.batchAttempts + 1;
      const firstFailedAt = delivery.batchAttempts === 0 ? now : delivery.firstFailedAt;
      const retryAt = now + retryDelayMs(failures, yield* Random.next);
      const error = sent.failure;
      const rejected =
        error._tag === "HttpClientError" &&
        error.reason._tag === "StatusCodeError" &&
        REJECTED_BATCH_STATUSES.has(error.reason.response.status);
      if (!rejected && now - firstFailedAt < MAX_BATCH_RETRY_MS) {
        yield* Ref.set(deliveryRef, {
          failedBatch: batch,
          batchAttempts,
          firstFailedAt,
          failures,
          retryAt,
        });
        yield* Effect.logDebug("Failed to send telemetry batch; will retry", {
          attempt: batchAttempts,
          cause: error,
        });
        return;
      }
      yield* Ref.set(deliveryRef, {
        failedBatch: [],
        batchAttempts: 0,
        firstFailedAt: 0,
        failures,
        retryAt,
      });
      yield* Effect.logWarning(
        rejected
          ? "Dropped telemetry batch the endpoint rejected"
          : "Dropped telemetry batch after repeated send failures",
        { events: batch.length, attempts: batchAttempts, cause: error },
      );
      return;
    }
  }).pipe(flushLock.withPermit);

  const flushWhenDue = Effect.gen(function* () {
    const { retryAt } = yield* Ref.get(deliveryRef);
    if ((yield* Clock.currentTimeMillis) >= retryAt) {
      yield* flush;
    }
  });

  const startedAtMs = yield* Clock.currentTimeMillis;
  const enabled = envAllowedAtStartup && policyAllows && !userOptedOut && distinctId !== null;
  const { quietUntilMs, markerError, uncleanExit } = enabled
    ? yield* UncleanExit.startSession({
        stateDir: serverConfig.stateDir,
        isDesktopBackend,
        sessionId,
        version: packageJson.version,
        startedAtMs,
      })
    : { quietUntilMs: 0, markerError: undefined, uncleanExit: Option.none() };

  const record: AnalyticsService["Service"]["record"] = Effect.fn("AnalyticsService.record")(
    function* (event, properties, options) {
      if (!envAllowedAtStartup || !policyAllows || userOptedOut || !distinctId) return false;
      // Startup events wait in the buffer for shell consent; flush sends or drops them then.
      if (!(yield* shellConsentPending) && !(yield* telemetryEnabled)) return false;
      if (quietUntilMs > 0 && (yield* Clock.currentTimeMillis) < quietUntilMs) return false;

      // Catch Node UUID defects too; best-effort telemetry drops events without UUIDs.
      const uuid =
        options?.uuid !== undefined && UUID_PATTERN.test(options.uuid)
          ? Exit.succeed(options.uuid)
          : yield* Effect.exit(crypto.uuidV7());
      if (Exit.isFailure(uuid)) return false;

      const enqueueResult = yield* enqueueBufferedEvent(
        uuid.value,
        event,
        yield* internalDevice,
        properties,
        options,
      );
      if (enqueueResult.dropped) {
        yield* Effect.logDebug("analytics buffer full; dropping oldest event", {
          size: enqueueResult.size,
          event,
        });
      }
      return true;
    },
  );

  const recordOwners: AnalyticsService["Service"]["recordOwners"] = Effect.fn(
    "AnalyticsService.recordOwners",
  )((owners, observedBy) =>
    Effect.forEach(
      owners,
      ({ source, ownerId }) =>
        Ref.modify(recordedOwnersRef, (recorded) => {
          const key = `${source}:${ownerId}`;
          const seen = recorded[observedBy];
          return seen.has(key) || seen.size >= MAX_RECORDED_OWNERS
            ? [false, recorded]
            : [true, { ...recorded, [observedBy]: new Set(seen).add(key) }];
        }).pipe(
          Effect.flatMap((isNew) =>
            isNew
              ? record("install.owner_observed", { ownerSource: source, ownerId, observedBy })
              : Effect.void,
          ),
        ),
      { discard: true },
    ),
  );

  yield* Effect.forever(Effect.sleep(FLUSH_INTERVAL_MS).pipe(Effect.andThen(flushWhenDue)), {
    disableYield: true,
  }).pipe(Effect.forkScoped);

  const milestonesDir = path.join(serverConfig.stateDir, MILESTONES_DIR);
  // "wx" fails when the marker exists, so concurrent claims report one event.
  const claimMarker = (markerPath: string) =>
    fileSystem.writeFileString(markerPath, "1\n", { flag: "wx" }).pipe(
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );

  const recordMilestone: AnalyticsService["Service"]["recordMilestone"] = (event, properties) =>
    enabled && !userOptedOut
      ? claimMarker(path.join(milestonesDir, event)).pipe(
          Effect.flatMap((claimed) =>
            claimed ? Effect.asVoid(record(event, properties)) : Effect.void,
          ),
        )
      : Effect.void;

  const startupContext = Option.getOrUndefined(telemetryConfig.desktopStartup);
  yield* record("server.started", {
    ...(startupContext === undefined ? {} : { startupContext }),
    ...(markerError === undefined ? {} : { sessionMarkerError: markerError }),
  });
  if (Option.isSome(uncleanExit)) {
    yield* record("app.unclean_exit", uncleanExit.value.properties, uncleanExit.value.options);
  }
  // Opted-out launches never write the marker: enabling telemetry later makes the
  // next desktop launch the first measured one.
  if (enabled && serverConfig.mode === "desktop") {
    const firstLaunch = yield* claimMarker(
      path.join(serverConfig.stateDir, FIRST_LAUNCH_MARKER_FILE),
    );
    if (firstLaunch) {
      yield* fileSystem.makeDirectory(milestonesDir, { recursive: true }).pipe(Effect.ignoreCause);
      yield* record("app.first_launch");
    }
  }
  // A backend restart inside a running app is not a launch the user made.
  if (startupContext === "launch") {
    yield* record("app.launched");
  }

  // Desktop quit stops the server, so this is the app session length there.
  // The marker goes before the flush: a stop killed during a slow send was still clean.
  // One budget for the whole stop, so the marker's file work cannot delay the flush's deadline.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const removeError = enabled
        ? yield* UncleanExit.endSession(serverConfig.stateDir)
        : undefined;
      const now = yield* Clock.currentTimeMillis;
      yield* record("server.stopped", {
        uptimeMs: now - startedAtMs,
        ...(removeError === undefined ? {} : { sessionMarkerError: removeError }),
      });
    }).pipe(
      Effect.ignoreCause,
      Effect.andThen(flush),
      Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT),
      Effect.ignore,
    ),
  );

  const preference: AnalyticsService["Service"]["preference"] = Effect.map(
    environmentOptOut,
    (environmentOff): TelemetryPreference => {
      const lockedBy = !policyAllows ? "policy" : environmentOff ? "environment" : null;
      return { enabled: lockedBy === null && !userOptedOut, lockedBy };
    },
  );

  const setUserEnabled: AnalyticsService["Service"]["setUserEnabled"] = Effect.fn(
    "AnalyticsService.setUserEnabled",
  )(function* (on) {
    yield* TelemetryOptOut.save(!on).pipe(Effect.provideContext(identityContext));
    userOptedOut = !on;
    if (!on) {
      // Nothing recorded before the switch goes out after it.
      yield* Ref.set(bufferRef, []);
      yield* Ref.update(deliveryRef, (delivery) => ({
        ...delivery,
        failedBatch: [],
        batchAttempts: 0,
      }));
    } else if (distinctId === null && envAllowedAtStartup && policyAllows) {
      const identity = yield* getTelemetryIdentity.pipe(Effect.provideContext(identityContext));
      distinctId = identity.distinctId;
      installId = identity.installId;
    }
    return yield* preference;
  });

  return AnalyticsService.of({
    record,
    recordMilestone,
    flush,
    recordOwners,
    sendNow,
    enabled,
    preference,
    setUserEnabled,
    sessionId,
    internalDevice,
    setInternalDevice,
  });
});

export const layer = Layer.effect(AnalyticsService, make);
