/**
 * Tiered telemetry (`/v2/events`) and Cue PostHog telemetry (when `T3CODE_POSTHOG_KEY` is set).
 * Each event carries a uuid so retries are deduplicated.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCueBuildKind, type CueBuildKind } from "@t3tools/shared/cueIdentity";
import { resolveTelemetryStatus } from "@t3tools/shared/otelEnvironment";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { scrubErrorTag, scrubModelId } from "@t3tools/shared/telemetryScrub";
import type { ClientOs } from "@t3tools/contracts/baseSchemas";
import {
  sendingTelemetryTier,
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
  type TelemetryPreference,
} from "@t3tools/contracts/server";
import {
  isTelemetryTierBelow,
  type ServerSettingsError,
  type TelemetryTier,
} from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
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
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { projectEvent } from "./eventProjection.ts";
import { getServerOwners, getTelemetryIdentity, type TelemetryOwner } from "./Identify.ts";
import * as TelemetryOptOut from "./TelemetryOptOut.ts";
import * as UncleanExit from "./UncleanExit.ts";

type SendingTier = Exclude<TelemetryTier, "off">;

interface BufferedAnalyticsEvent {
  readonly uuid: string;
  readonly event: string;
  /** The tier the event was collected at. It is sent in a batch that declares this tier. */
  readonly tier: SendingTier;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly capturedAt: string;
  /** Events without an install ID are sent alone and omit the host context. */
  readonly installId: string | null;
  readonly isInternal: boolean;
  /** Set for an event that belongs to an earlier session, such as a crash it could not send. */
  readonly sessionId?: string;
  /** Sent under its own id, without the install id, so it links to nothing else. */
  readonly anonymous?: true;
}

/**
 * An automatic error report: closed codes and app frames, never a message or a stack. Callers
 * take the frames from the stack with `extractAppStackFrames`.
 */
export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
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
// One report per error fingerprint in this window; repeats are counted and sent with the next.
const ERROR_REPORT_WINDOW_MS = 60 * 60_000;
const MAX_ERROR_FINGERPRINTS = 500;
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

const IDLE_DELIVERY: DeliveryState = {
  failedBatch: [],
  batchAttempts: 0,
  firstFailedAt: 0,
  failures: 0,
  retryAt: 0,
};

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
  posthogHost: Config.String("T3CODE_POSTHOG_HOST").pipe(
    Config.orElse(() => Config.String("T3CODE_TELEMETRY_HOST")),
    Config.withDefault("https://us.i.posthog.com"),
  ),
  ingestHost: Config.String("T3CODE_TELEMETRY_HOST").pipe(
    Config.withDefault("https://ingest.t3.codes"),
  ),
  telemetryEnabledConfig: Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(Config.option),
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
    /** This host's tier and any lock or pause. */
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    /** Emits the status now and after each change, for clients that show it. */
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    /**
     * Whether the event was queued to send. False when telemetry is off or the event is not
     * sent at the current tier. In tiered mode only the fields `eventProjection.ts` lists are kept.
     */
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

    /** Queues an `error.reported` at Full, once per fingerprint per hour. */
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;

    /**
     * Saves a telemetry choice on this host unless a policy or the environment locks it. Lowering
     * drops what is queued above the new tier. `fleet_sync` can only lower.
     */
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;

    readonly flush: Effect.Effect<void>;

    /**
     * Records `install.owner_observed` for each owner of this install that the
     * server read itself or a connecting client reported. Each owner is sent once
     * per server process, so reconnects and repeated reads are free. An opt-out forgets them, so
     * a link counts again only when its owner is observed afresh.
     */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;

    /**
     * `recordOwners` for owners that stay observed until the scope closes, such as a connected
     * client's. They are observed again when telemetry is turned back on.
     */
    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, Scope.Scope>;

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

const isEnvDisabled = (env: Readonly<Record<string, string | undefined>>) => {
  const status = resolveTelemetryStatus({ env, configuredTier: "minimal" });
  return status.lockedBy === "environment" && status.effectiveTier === "off";
};

const isDoNotTrackActive = (env: Readonly<Record<string, string | undefined>>) =>
  resolveTelemetryStatus({
    env: { DO_NOT_TRACK: env.DO_NOT_TRACK },
    configuredTier: "minimal",
  }).effectiveTier === "off";

/** @public */
export const make = Effect.gen(function* () {
  const telemetryConfig = yield* TelemetryEnvConfig;
  // Desktop shell discovery updates this record in place, so it is read again for each status.
  const hostEnvironment = yield* HostProcess.Environment;
  // A managed policy can switch analytics off over the environment, never on.
  const deniedByPolicy = ManagedPolicy.deniedBy(yield* ManagedPolicy.ManagedPolicy, "telemetry");
  const policyAllows = deniedByPolicy === undefined;
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  // A saved choice that cannot be read never turns telemetry on.
  const readSavedTier = Option.match(settings, {
    onNone: () => Effect.succeed<TelemetryTier | undefined>(undefined),
    onSome: (service) =>
      service.getSettings.pipe(
        Effect.map((saved): TelemetryTier | undefined => saved.telemetryTier),
        Effect.orElseSucceed((): TelemetryTier => "off"),
      ),
  });

  const userOptOut = yield* TelemetryOptOut.load;
  let userOptedOut = userOptOut.optedOut;
  const hasPostHogKey = telemetryConfig.ingestKey.trim().length > 0;

  const awaitingShellConsent = hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1";
  const enabledByDefault = !isEnvDisabled(hostEnvironment);
  const enabledAtStartup = Option.getOrElse(
    telemetryConfig.telemetryEnabledConfig,
    () => enabledByDefault,
  );
  const envAllowedAtStartup = enabledAtStartup && !isDoNotTrackActive(hostEnvironment);
  const shellConsentPending = Effect.sync(
    () => awaitingShellConsent && hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1",
  );
  const environmentOptOut = Effect.suspend(() => {
    if (isDoNotTrackActive(hostEnvironment)) return Effect.succeed(true);
    if (!awaitingShellConsent || hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1") {
      if (hostEnvironment.T3CODE_TELEMETRY_ENABLED !== undefined) {
        return Effect.succeed(isEnvDisabled(hostEnvironment));
      }
      return Effect.succeed(!enabledAtStartup);
    }
    return Effect.succeed(isEnvDisabled(hostEnvironment));
  });

  const resolveStatus = (configuredTier: TelemetryTier | undefined): ServerTelemetryStatus => {
    const envForStatus =
      hostEnvironment.T3CODE_TELEMETRY_ENABLED === undefined &&
      Option.isSome(telemetryConfig.telemetryEnabledConfig) &&
      !telemetryConfig.telemetryEnabledConfig.value
        ? { ...hostEnvironment, T3CODE_TELEMETRY_ENABLED: "false" }
        : hostEnvironment;
    const base = resolveTelemetryStatus({
      env: envForStatus,
      configuredTier,
      deniedByPolicy,
    });
    const status = userOptedOut ? { ...base, effectiveTier: "off" as const } : base;
    // A cached PATH does not establish consent from the current login shell.
    return hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1" &&
      status.effectiveTier !== "off"
      ? { ...status, paused: true }
      : status;
  };
  const statusRef = yield* SubscriptionRef.make(resolveStatus(yield* readSavedTier));
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A disabled or paused host has no reason to read or create an install ID.
  const identityContext = yield* Effect.context<
    Effect.Services<typeof getTelemetryIdentity> | Effect.Services<typeof TelemetryOptOut.save>
  >();
  const identity = yield* Effect.cached(
    getTelemetryIdentity.pipe(Effect.provideContext(identityContext)),
  );
  let { distinctId, installId: posthogInstallId } =
    hasPostHogKey && envAllowedAtStartup && policyAllows && !userOptedOut
      ? yield* getTelemetryIdentity
      : { distinctId: null as string | null, installId: null as string | null };

  const crypto = yield* SecureRandom.SecureRandom;
  const bufferRef = yield* Ref.make<ReadonlyArray<BufferedAnalyticsEvent>>([]);
  const deliveryRef = yield* Ref.make<DeliveryState>(IDLE_DELIVERY);
  const recordedOwnersRef = yield* Ref.make<
    Readonly<Record<"server" | "client", ReadonlySet<string>>>
  >({ server: new Set(), client: new Set() });
  const errorReportsRef = yield* Ref.make<
    ReadonlyMap<string, { readonly sentAt: number; readonly suppressed: number }>
  >(new Map());
  // The background flush and the shutdown flush must not send the same batch at once.
  const flushLock = yield* Semaphore.make(1);
  // One tier write at a time, so an older fleet sync cannot land after a newer opt-out.
  const setTierLock = yield* Semaphore.make(1);
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const isDesktopBackend = serverConfig.mode === "desktop";
  const clientType = isDesktopBackend ? "desktop-app" : "cli-web-client";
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
  const releaseContext = {
    appVersion: packageJson.version,
    channel: ServerConfig.telemetryChannel,
  };
  const hostContext = {
    ...releaseContext,
    platform: hostPlatform,
    os: serverOsFromNodePlatform(hostPlatform),
    arch: hostArchitecture,
    ...(wslDistro === undefined ? {} : { wslDistro }),
    serverMode: serverConfig.mode,
    clientType,
  };

  /** What `events` may still send at `tier`: Full events lose their Full fields at Minimal. */
  const fitToTier = (
    events: ReadonlyArray<BufferedAnalyticsEvent>,
    tier: TelemetryTier,
  ): ReadonlyArray<BufferedAnalyticsEvent> => {
    if (tier === "off") return [];
    if (tier === "full" || hasPostHogKey) return events;
    return events.flatMap((event) => {
      if (event.tier === "minimal") return [event];
      const projected = projectEvent("minimal", event.event, event.properties);
      return projected === undefined
        ? []
        : [{ ...event, tier: "minimal" as const, properties: projected.properties }];
    });
  };

  // Counts the reductions so far. Work that began before one, such as a send still waiting for
  // its answer or an event being written, compares its count afterwards and is dropped when it
  // changed. A tier that is back by then does not bring the work back.
  const revoked = { all: 0, full: 0 };
  const revokedSince = (before: typeof revoked, tier: SendingTier) =>
    revoked.all !== before.all || (tier === "full" && revoked.full !== before.full);
  // Owners that stay observed, such as a connected client's. Set below.
  let observeOwnersAgain: Effect.Effect<void> = Effect.void;

  /**
   * Resolves the status again, with a new saved tier when one is given, and drops what a lower
   * tier no longer allows: queued events, the batch waiting for a retry, and at `off` the
   * owners already linked.
   */
  const applyStatus = Effect.fnUntraced(function* (configuredTier?: TelemetryTier) {
    const previous = yield* SubscriptionRef.get(statusRef);
    const status = resolveStatus(configuredTier ?? previous.configuredTier);
    const tier = sendingTelemetryTier(status);
    const resumed = sendingTelemetryTier(previous) === "off" && tier !== "off";
    if (isTelemetryTierBelow(tier, sendingTelemetryTier(previous))) {
      revoked.full += 1;
      if (tier === "off") revoked.all += 1;
      yield* Ref.update(bufferRef, (events) => fitToTier(events, tier));
      // Repeat counts from before the reduction never ride on a later opt-in.
      yield* Ref.set(errorReportsRef, new Map());
      yield* Ref.update(deliveryRef, (delivery) => {
        const failedBatch = fitToTier(delivery.failedBatch, tier);
        return failedBatch.length === 0 ? IDLE_DELIVERY : { ...delivery, failedBatch };
      });
      if (tier === "off") {
        yield* Ref.set(recordedOwnersRef, { server: new Set<string>(), client: new Set<string>() });
      }
    }
    if (
      status.effectiveTier !== previous.effectiveTier ||
      status.configuredTier !== previous.configuredTier ||
      status.paused !== previous.paused ||
      status.lockedBy !== previous.lockedBy ||
      status.lockDetail !== previous.lockDetail
    ) {
      yield* SubscriptionRef.set(statusRef, status);
    }
    // After the new status is set, so the observations are recorded at it.
    if (resumed) yield* observeOwnersAgain;
    // The level can drop while the owners are read, so the caller gets the status as it is now.
    return yield* SubscriptionRef.get(statusRef);
  });
  const syncStatus = applyStatus();
  const sendingTier = Effect.map(syncStatus, sendingTelemetryTier);

  const posthogEnabled = Effect.suspend(() => {
    if (!hasPostHogKey || !policyAllows || userOptedOut) return Effect.succeed(false);
    if (awaitingShellConsent && hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1") {
      return Effect.succeed(false);
    }
    return Effect.map(environmentOptOut, (optedOut) => !optedOut);
  });

  // A queued settings push can be older than a level set since, so each push reads the saved
  // level again under the lock. One read after subscribing covers a change made before it.
  const applySavedTier = setTierLock.withPermit(Effect.flatMap(readSavedTier, applyStatus));
  if (Option.isSome(settings)) {
    const changes = yield* settings.value.subscribeChanges;
    yield* applySavedTier;
    yield* Stream.runForEach(changes, () => applySavedTier).pipe(Effect.forkScoped);
  }

  const postPostHogBatch = (events: ReadonlyArray<BufferedAnalyticsEvent>) => {
    const sendAs = distinctId;
    if (!sendAs) return Effect.void;
    return HttpClientRequest.post(`${telemetryConfig.posthogHost}/batch/`).pipe(
      HttpClientRequest.bodyJson({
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
                ...(posthogInstallId === null ? {} : { installId: posthogInstallId }),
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
      }),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(SEND_TIMEOUT),
    );
  };

  const postEvents = (tier: SendingTier, events: ReadonlyArray<BufferedAnalyticsEvent>) => {
    if (hasPostHogKey) return postPostHogBatch(events);
    const installId = events[0]?.installId ?? null;
    return HttpClientRequest.post(`${telemetryConfig.ingestHost}/v2/events`).pipe(
      HttpClientRequest.bodyJson({
        schemaVersion: 2,
        tier,
        installId,
        context: installId === null ? releaseContext : hostContext,
        events: events.map((event) => ({
          uuid: event.uuid,
          event: event.event,
          timestamp: event.capturedAt,
          properties: event.properties,
        })),
      }),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(SEND_TIMEOUT),
    );
  };

  const sendNow: AnalyticsService["Service"]["sendNow"] = Effect.fn("AnalyticsService.sendNow")(
    function* (event, properties, options) {
      if (!hasPostHogKey) return false;
      const uuid = yield* crypto.uuidV7();
      const capturedAt = DateTime.formatIso(yield* DateTime.now);
      if (!options?.anonymous && distinctId !== null && (yield* posthogEnabled)) {
        yield* postPostHogBatch([
          {
            uuid,
            event,
            tier: "full",
            properties,
            capturedAt,
            installId: posthogInstallId,
            isInternal: yield* internalDevice,
          },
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
      yield* HttpClientRequest.post(`${telemetryConfig.posthogHost}/batch/`).pipe(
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

  // A batch holds one tier. Events without an install ID or anonymous events go out alone.
  const takeBatch = Ref.modify(bufferRef, (current) => {
    const first = current[0];
    if (first === undefined) return [current, current] as const;
    let size = 1;
    while (
      first.installId !== null &&
      !first.anonymous &&
      size < telemetryConfig.flushBatchSize &&
      current[size]?.tier === first.tier &&
      current[size]?.installId === first.installId &&
      !current[size]?.anonymous
    ) {
      size += 1;
    }
    return [current.slice(0, size), current.slice(size)] as const;
  });

  // Back off even after dropping rejected batches so a bad payload cannot drain the queue in a tight loop.
  const flush: AnalyticsService["Service"]["flush"] = Effect.gen(function* () {
    // Hold the buffer until consent is known; flush drops or sends once shell discovery finishes.
    if (yield* shellConsentPending) return;
    while (true) {
      if (hasPostHogKey) {
        if (!(yield* posthogEnabled) || distinctId === null) return;
      } else if ((yield* sendingTier) === "off") {
        return;
      }
      const delivery = yield* Ref.get(deliveryRef);
      const batch = delivery.failedBatch.length > 0 ? delivery.failedBatch : yield* takeBatch;
      const first = batch[0];
      if (first === undefined) return;

      const before = { ...revoked };
      const sent = yield* Effect.result(postEvents(first.tier, batch));
      if (Result.isSuccess(sent)) {
        yield* Ref.set(deliveryRef, IDLE_DELIVERY);
        continue;
      }
      // Consent for this batch ended while the request was out, so it is never tried again.
      if (revokedSince(before, first.tier)) {
        yield* Ref.set(deliveryRef, IDLE_DELIVERY);
        return;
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
        // Checked again in the write itself: a reduction since the check above drops the batch.
        yield* Ref.update(deliveryRef, () =>
          revokedSince(before, first.tier)
            ? IDLE_DELIVERY
            : { failedBatch: batch, batchAttempts, firstFailedAt, failures, retryAt },
        );
        yield* Effect.logDebug("Failed to send telemetry batch; will retry", {
          attempt: batchAttempts,
          cause: error,
        });
        return;
      }
      yield* Ref.set(deliveryRef, { ...IDLE_DELIVERY, failures, retryAt });
      yield* Effect.logWarning(
        rejected
          ? "Dropped telemetry batch the endpoint rejected"
          : "Dropped telemetry batch after repeated send failures",
        { events: batch.length, attempts: batchAttempts, cause: error },
      );
      return;
    }
  }).pipe(flushLock.withPermit);

  // Also the only place a finished desktop shell discovery is noticed, so it runs every interval.
  const flushWhenDue = Effect.gen(function* () {
    yield* syncStatus;
    const { retryAt } = yield* Ref.get(deliveryRef);
    if ((yield* Clock.currentTimeMillis) >= retryAt) {
      yield* flush;
    }
  });

  const startedAtMs = yield* Clock.currentTimeMillis;
  const enabled =
    hasPostHogKey && envAllowedAtStartup && policyAllows && !userOptedOut && distinctId !== null;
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
      if (hasPostHogKey) {
        if (!envAllowedAtStartup || !policyAllows || userOptedOut || !distinctId) return false;
        // Startup events wait in the buffer for shell consent; flush sends or drops them then.
        if (!(yield* shellConsentPending) && !(yield* posthogEnabled)) return false;
        if (quietUntilMs > 0 && (yield* Clock.currentTimeMillis) < quietUntilMs) return false;

        // Catch Node UUID defects too; best-effort telemetry drops events without UUIDs.
        const uuid =
          options?.uuid !== undefined && UUID_PATTERN.test(options.uuid)
            ? Exit.succeed(options.uuid)
            : yield* Effect.exit(crypto.uuidV7());
        if (Exit.isFailure(uuid)) return false;

        const isInternal = yield* internalDevice;
        const now = yield* DateTime.now;
        const capturedAt =
          options?.capturedAtMs === undefined
            ? undefined
            : DateTime.make(options.capturedAtMs).pipe(Option.getOrUndefined);
        const earlierSessionId =
          options?.sessionId !== undefined && UUID_PATTERN.test(options.sessionId)
            ? options.sessionId
            : undefined;
        const dropped = yield* Ref.modify(bufferRef, (current) => {
          const next: ReadonlyArray<BufferedAnalyticsEvent> = [
            ...current,
            {
              uuid: uuid.value,
              event,
              tier: "full",
              properties: properties ?? {},
              capturedAt: DateTime.formatIso(capturedAt ?? now),
              installId: options?.anonymous === true ? null : posthogInstallId,
              isInternal,
              ...(earlierSessionId === undefined ? {} : { sessionId: earlierSessionId }),
              ...(options?.anonymous === true ? { anonymous: true as const } : {}),
            },
          ];
          const overflow = Math.max(0, next.length - telemetryConfig.maxBufferedEvents);
          return [overflow > 0, next.slice(overflow)] as const;
        });
        if (dropped) {
          yield* Effect.logDebug("analytics buffer full; dropping oldest event", { event });
        }
        return true;
      }

      const tier = yield* sendingTier;
      if (tier === "off") return false;
      const projected = projectEvent(tier, event, properties);
      if (projected === undefined) return false;
      const before = { ...revoked };
      const { installId } = yield* identity;
      if (installId === null) return false;

      // Catch Node UUID defects too; best-effort telemetry drops events without UUIDs.
      const uuid =
        options?.uuid !== undefined && UUID_PATTERN.test(options.uuid)
          ? Exit.succeed(options.uuid)
          : yield* Effect.exit(crypto.uuidV7());
      if (Exit.isFailure(uuid)) return false;

      const capturedAt = DateTime.formatIso(yield* DateTime.now);
      const dropped = yield* Ref.modify(bufferRef, (current) => {
        // The tier dropped while this event was being prepared, so it is not queued.
        if (revokedSince(before, tier)) return [undefined, current] as const;
        const next: ReadonlyArray<BufferedAnalyticsEvent> = [
          ...current,
          {
            uuid: uuid.value,
            event,
            tier,
            capturedAt,
            properties: projected.properties,
            installId: projected.omitInstallId ? null : installId,
            isInternal: false,
          },
        ];
        const overflow = Math.max(0, next.length - telemetryConfig.maxBufferedEvents);
        return [overflow > 0, next.slice(overflow)] as const;
      });
      if (dropped === undefined) return false;
      if (dropped) {
        yield* Effect.logDebug("analytics buffer full; dropping oldest event", { event });
      }
      return true;
    },
  );

  const recordError: AnalyticsService["Service"]["recordError"] = Effect.fn(
    "AnalyticsService.recordError",
  )(function* (report) {
    if ((yield* sendingTier) !== "full") return false;
    const appFrames = report.appFrames ?? [];
    const errorTag = scrubErrorTag(report.errorTag);
    const fingerprint = hashTelemetryId(
      [report.runtime, report.source, errorTag, ...appFrames.slice(0, 3)].join("|"),
    ).slice(0, 16);
    const now = yield* Clock.currentTimeMillis;
    const suppressedCount = yield* Ref.modify(errorReportsRef, (reports) => {
      const last = reports.get(fingerprint);
      const next = new Map(reports);
      if (last !== undefined && now - last.sentAt < ERROR_REPORT_WINDOW_MS) {
        next.set(fingerprint, { ...last, suppressed: last.suppressed + 1 });
        return [undefined, next] as const;
      }
      // Re-inserting keeps the map in last-sent order, so the first key is the oldest.
      next.delete(fingerprint);
      if (next.size >= MAX_ERROR_FINGERPRINTS) next.delete(next.keys().next().value!);
      next.set(fingerprint, { sentAt: now, suppressed: 0 });
      return [last?.suppressed ?? 0, next] as const;
    });
    if (suppressedCount === undefined) return false;
    return yield* record("error.reported", {
      runtime: report.runtime,
      source: report.source,
      errorTag,
      fingerprint,
      appFrames,
      provider: report.provider,
      rawModel: report.rawModel === undefined ? undefined : scrubModelId(report.rawModel),
      ...(suppressedCount > 0 ? { suppressedCount } : {}),
    });
  });

  const setTier: AnalyticsService["Service"]["setTier"] = Effect.fn("AnalyticsService.setTier")(
    function* (input) {
      const before = yield* syncStatus;
      if (before.lockedBy !== undefined) {
        return yield* new TelemetryLockedError({
          lockedBy: before.lockedBy,
          ...(before.lockDetail === undefined ? {} : { lockDetail: before.lockDetail }),
          effectiveTier: before.effectiveTier,
        });
      }
      const saved = Option.isSome(settings) ? yield* settings.value.getSettings : undefined;
      const fleetSync = input.source === "fleet_sync";
      // A choice older than the one saved here is stale. Device clocks differ, so a tie or an
      // unreadable time is not stale, and a stale choice made on this host can still lower.
      const given = input.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
      const stale = Date.parse(given) < Date.parse(saved?.telemetryTierUpdatedAt ?? "");
      // The saved level can be newer than the status: a settings push may still be queued.
      const current = saved?.telemetryTier ?? before.configuredTier;
      const lowers = isTelemetryTierBelow(input.tier, current);
      // Another device's choice only lowers, and only when it has the time the user made it: a
      // default is not a choice. Any write raises only when the user reviewed this host for it,
      // so a reduction that arrives after a lower choice cannot undo that choice.
      const timed = Number.isFinite(Date.parse(input.updatedAt ?? ""));
      const raises = isTelemetryTierBelow(current, input.tier);
      if (fleetSync ? stale || !lowers || !timed : raises && (stale || input.raise !== true)) {
        return before;
      }
      // The saved time never moves back, so a raise older than it stays stale. A stale reduction
      // and one with no time on a host whose clock is behind both keep the saved time.
      const savedAt = saved?.telemetryTierUpdatedAt;
      const updatedAt =
        savedAt != null && Date.parse(given) < Date.parse(savedAt) ? savedAt : given;
      if (input.tier !== "off" && userOptedOut) {
        userOptedOut = false;
        yield* TelemetryOptOut.save(false).pipe(
          Effect.provideContext(identityContext),
          Effect.ignore,
        );
      }
      if (Option.isSome(settings)) {
        yield* settings.value.updateSettings({
          telemetryTier: input.tier,
          telemetryTierUpdatedAt: updatedAt,
        });
      }
      return yield* applyStatus(input.tier);
    },
    setTierLock.withPermit,
  );

  const recordOwners: AnalyticsService["Service"]["recordOwners"] = Effect.fn(
    "AnalyticsService.recordOwners",
  )(function* (owners, observedBy) {
    // An owner refused now stays unrecorded, so it is sent when it is next observed.
    if (hasPostHogKey) {
      if (!(yield* posthogEnabled) && !(yield* shellConsentPending)) return;
    } else if ((yield* sendingTier) === "off") {
      return;
    }
    yield* Effect.forEach(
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
              : Effect.succeed(true),
          ),
          // A link that was not queued is not recorded, so its next observation sends it.
          Effect.flatMap((queued) =>
            queued
              ? Effect.void
              : Ref.update(recordedOwnersRef, (recorded) => {
                  const seen = new Set(recorded[observedBy]);
                  seen.delete(`${source}:${ownerId}`);
                  return { ...recorded, [observedBy]: seen };
                }),
          ),
        ),
      { discard: true },
    );
  });

  const watched = new Set<{
    readonly owners: ReadonlyArray<TelemetryOwner>;
    readonly observedBy: "server" | "client";
  }>();
  const watchOwners: AnalyticsService["Service"]["watchOwners"] = (owners, observedBy) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const entry = { owners, observedBy };
        watched.add(entry);
        return entry;
      }),
      (entry) => Effect.sync(() => watched.delete(entry)),
    ).pipe(Effect.andThen(recordOwners(owners, observedBy)));

  // When collection resumes, nothing is replayed from memory. The linked account is read again,
  // and clients that are still connected count as observed now.
  const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  observeOwnersAgain = Effect.gen(function* () {
    if (Option.isSome(secrets)) {
      const owners = yield* getServerOwners.pipe(
        Effect.provideService(ServerSecretStore.ServerSecretStore, secrets.value),
      );
      yield* recordOwners(owners, "server");
    }
    for (const { owners, observedBy } of watched) yield* recordOwners(owners, observedBy);
  });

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

  if (hasPostHogKey) {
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
        yield* fileSystem
          .makeDirectory(milestonesDir, { recursive: true })
          .pipe(Effect.ignoreCause);
        yield* record("app.first_launch");
      }
    }
    // A backend restart inside a running app is not a launch the user made.
    if (startupContext === "launch") {
      yield* record("app.launched");
    }
  }

  // Desktop quit stops the server, so this is the app session length there.
  // The marker goes before the flush: a stop killed during a slow send was still clean.
  // One budget for the whole stop, so the marker's file work cannot delay the flush's deadline.
  yield* Effect.addFinalizer(() =>
    (hasPostHogKey
      ? Effect.gen(function* () {
          const removeError = enabled
            ? yield* UncleanExit.endSession(serverConfig.stateDir)
            : undefined;
          const now = yield* Clock.currentTimeMillis;
          yield* record("server.stopped", {
            uptimeMs: now - startedAtMs,
            ...(removeError === undefined ? {} : { sessionMarkerError: removeError }),
          });
        })
      : Effect.void
    ).pipe(
      Effect.ignoreCause,
      Effect.andThen(flush),
      Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT),
      Effect.ignore,
    ),
  );

  const preference: AnalyticsService["Service"]["preference"] = Effect.gen(function* () {
    const environmentOff = yield* environmentOptOut;
    const lockedBy = !policyAllows ? "policy" : environmentOff ? "environment" : null;
    const status = yield* syncStatus;
    return {
      enabled: lockedBy === null && !userOptedOut && status.configuredTier !== "off",
      lockedBy,
    } satisfies TelemetryPreference;
  });

  const setUserEnabled: AnalyticsService["Service"]["setUserEnabled"] = Effect.fn(
    "AnalyticsService.setUserEnabled",
  )(function* (on) {
    yield* TelemetryOptOut.save(!on).pipe(Effect.provideContext(identityContext));
    userOptedOut = !on;
    if (!on) {
      revoked.all += 1;
      revoked.full += 1;
      // Nothing recorded before the switch goes out after it.
      yield* Ref.set(bufferRef, []);
      yield* Ref.set(errorReportsRef, new Map());
      yield* Ref.set(recordedOwnersRef, { server: new Set<string>(), client: new Set<string>() });
      yield* Ref.set(deliveryRef, IDLE_DELIVERY);
    } else if (hasPostHogKey && distinctId === null && envAllowedAtStartup && policyAllows) {
      const loaded = yield* getTelemetryIdentity.pipe(Effect.provideContext(identityContext));
      distinctId = loaded.distinctId;
      posthogInstallId = loaded.installId;
    }
    yield* applyStatus();
    return yield* preference;
  });

  return AnalyticsService.of({
    status: syncStatus,
    statusChanges: SubscriptionRef.changes(statusRef),
    record,
    recordMilestone,
    recordError,
    setTier,
    flush,
    recordOwners,
    watchOwners,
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
