// T3 ingest retains events and deduplicates retries by UUID.
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveTelemetryStatus } from "@t3tools/shared/otelEnvironment";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { scrubErrorTag, scrubModelId } from "@t3tools/shared/telemetryScrub";
import type { ClientOs } from "@t3tools/contracts/baseSchemas";
import {
  sendingTelemetryTier,
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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

interface DeliveryState {
  readonly failedBatch: ReadonlyArray<BufferedAnalyticsEvent>;
  readonly batchAttempts: number;
  readonly firstFailedAt: number;
  readonly failures: number;
  readonly retryAt: number;
}

// Retry delays shorter than this still wait for the next background check.
const FLUSH_INTERVAL_MS = 10_000;
// An install ID that stays unreadable is not read and logged again for every event.
const IDENTITY_RETRY_DELAY = "1 minute";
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

const TelemetryEnvConfig = Config.all({
  ingestHost: Config.String("T3CODE_TELEMETRY_HOST").pipe(
    Config.withDefault("https://ingest.t3.codes"),
  ),
  flushBatchSize: Config.Number("T3CODE_TELEMETRY_FLUSH_BATCH_SIZE").pipe(Config.withDefault(20)),
  maxBufferedEvents: Config.Number("T3CODE_TELEMETRY_MAX_BUFFERED_EVENTS").pipe(
    Config.withDefault(1_000),
  ),
  wslDistroName: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
});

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

/** The tier an event may be sent at, and the reductions seen when that tier was read. */
export interface TelemetryConsent {
  readonly tier: TelemetryTier;
  readonly revoked: { readonly all: number; readonly full: number };
}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** This host's tier and any lock or pause. */
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    /** Emits the status now and after each change, for clients that show it. */
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    /**
     * Whether the event was queued to send. False when telemetry is off or the event is not
     * sent at the current tier. Only the fields `eventProjection.ts` lists for the tier are kept.
     * With `consent` the event is sent at that tier, and only while the tier has not been reduced
     * since, even if it is back by now.
     */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      consent?: TelemetryConsent,
    ) => Effect.Effect<boolean>;

    /**
     * Consent as it stands now. Read it when an event happens whose properties take time to
     * gather or whose record may be retried, so a later raise adds nothing to it.
     */
    readonly consent: Effect.Effect<TelemetryConsent>;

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
export const make = Effect.gen(function* () {
  const telemetryConfig = yield* TelemetryEnvConfig;
  // Desktop shell discovery updates this record in place, so it is read again for each status.
  const hostEnvironment = yield* HostProcess.Environment;
  // A managed policy can switch analytics off over the environment, never on.
  const deniedByPolicy = ManagedPolicy.deniedBy(yield* ManagedPolicy.ManagedPolicy, "telemetry");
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
  const resolveStatus = (configuredTier: TelemetryTier | undefined): ServerTelemetryStatus => {
    const status = resolveTelemetryStatus({ env: hostEnvironment, configuredTier, deniedByPolicy });
    // A cached PATH does not establish consent from the current login shell.
    return hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1" &&
      status.effectiveTier !== "off"
      ? { ...status, paused: true }
      : status;
  };
  const statusRef = yield* SubscriptionRef.make(resolveStatus(yield* readSavedTier));
  const httpClient = yield* HttpClient.HttpClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  // A disabled or paused host has no reason to read or create an install ID.
  const identityServices = yield* Effect.context<Effect.Services<typeof getTelemetryIdentity>>();
  const identity = yield* getTelemetryIdentity.pipe(
    Effect.provide(identityServices),
    Effect.cachedWithTTL((exit) =>
      Exit.isSuccess(exit) && exit.value.installId !== null
        ? Duration.infinity
        : IDENTITY_RETRY_DELAY,
    ),
  );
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
    clientType: serverConfig.mode === "desktop" ? "desktop-app" : "cli-web-client",
  };

  /** What `events` may still send at `tier`: Full events lose their Full fields at Minimal. */
  const fitToTier = (
    events: ReadonlyArray<BufferedAnalyticsEvent>,
    tier: TelemetryTier,
  ): ReadonlyArray<BufferedAnalyticsEvent> => {
    if (tier === "off") return [];
    if (tier === "full") return events;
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

  // A queued settings push can be older than a level set since, so each push reads the saved
  // level again under the lock. One read after subscribing covers a change made before it.
  const applySavedTier = setTierLock.withPermit(Effect.flatMap(readSavedTier, applyStatus));
  if (Option.isSome(settings)) {
    const changes = yield* settings.value.subscribeChanges;
    yield* applySavedTier;
    yield* Stream.runForEach(changes, () => applySavedTier).pipe(Effect.forkScoped);
  }

  const postEvents = (tier: SendingTier, events: ReadonlyArray<BufferedAnalyticsEvent>) => {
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

  // A batch holds one tier. Events without an install ID go out alone.
  const takeBatch = Ref.modify(bufferRef, (current) => {
    const first = current[0];
    if (first === undefined) return [current, current] as const;
    let size = 1;
    while (
      first.installId !== null &&
      size < telemetryConfig.flushBatchSize &&
      current[size]?.tier === first.tier &&
      current[size]?.installId === first.installId
    ) {
      size += 1;
    }
    return [current.slice(0, size), current.slice(size)] as const;
  });

  // Back off even after dropping rejected batches so a bad payload cannot drain the queue in a tight loop.
  const flush: AnalyticsService["Service"]["flush"] = Effect.gen(function* () {
    while (true) {
      if ((yield* sendingTier) === "off") return;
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

  const record: AnalyticsService["Service"]["record"] = Effect.fn("AnalyticsService.record")(
    function* (event, properties, consent) {
      const current = yield* sendingTier;
      const tier = consent?.tier ?? current;
      if (current === "off" || tier === "off") return false;
      if (consent !== undefined && revokedSince(consent.revoked, tier)) return false;
      const projected = projectEvent(tier, event, properties);
      if (projected === undefined) return false;
      const before = consent?.revoked ?? { ...revoked };
      const { installId } = yield* identity;
      if (installId === null) return false;

      // Catch Node UUID defects too; best-effort telemetry drops events without UUIDs.
      const uuid = yield* Effect.exit(crypto.uuidV7());
      if (Exit.isFailure(uuid)) return false;

      const capturedAt = DateTime.formatIso(yield* DateTime.now);
      const dropped = yield* Ref.modify(bufferRef, (current) => {
        // The tier dropped while this event was being prepared, so it is not queued.
        if (revokedSince(before, tier)) return [undefined, current] as const;
        // Coalesce only unsent reads. A retry must keep the original counts and UUID.
        const fields = projected.properties;
        if (
          event === "mcp.tool.invoked" &&
          fields.tool === "t3_thread_read" &&
          fields.batchSize === 1
        ) {
          const index = current.findLastIndex(
            (entry) =>
              entry.event === event &&
              entry.tier === tier &&
              entry.properties.tool === fields.tool &&
              entry.properties.callerProvider === fields.callerProvider &&
              entry.properties.callerOrigin === fields.callerOrigin &&
              entry.properties.delivery === fields.delivery &&
              entry.properties.outcome === fields.outcome &&
              entry.properties.errorCode === fields.errorCode &&
              entry.properties.mode === fields.mode,
          );
          const previous = current[index];
          if (previous && typeof previous.properties.batchSize === "number") {
            return [
              false,
              current.with(index, {
                ...previous,
                properties: { ...fields, batchSize: previous.properties.batchSize + 1 },
              }),
            ] as const;
          }
        }
        const next = [
          ...current,
          {
            uuid: uuid.value,
            event,
            tier,
            capturedAt,
            properties: projected.properties,
            installId: projected.omitInstallId ? null : installId,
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

  // Counted before the tier is read: a reduction in between leaves the consent already spent.
  const consent: AnalyticsService["Service"]["consent"] = Effect.gen(function* () {
    const before = { ...revoked };
    return { tier: yield* sendingTier, revoked: before };
  });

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
    if ((yield* sendingTier) === "off") return;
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

  yield* Effect.addFinalizer(() =>
    flush.pipe(Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT), Effect.ignore),
  );

  return AnalyticsService.of({
    status: syncStatus,
    statusChanges: SubscriptionRef.changes(statusRef),
    record,
    consent,
    recordError,
    setTier,
    flush,
    recordOwners,
    watchOwners,
  });
});

export const layer = Layer.effect(AnalyticsService, make);
