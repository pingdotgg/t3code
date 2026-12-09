import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
} from "@t3tools/contracts/relay";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ManagedRelay from "./managedRelay.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";

/** `unchecked`: this client does not health-check the row, see `setSwitchedOff` and `isRelayConnectable`. */
export type RelayEnvironmentAvailability =
  | "checking"
  | "online"
  | "offline"
  | "error"
  | "unchecked";

export interface RelayDiscoveredEnvironment {
  readonly environment: RelayClientEnvironmentRecord;
  readonly availability: RelayEnvironmentAvailability;
  readonly status: Option.Option<RelayEnvironmentStatusResponse>;
  readonly error: Option.Option<ConnectionAttemptError>;
  /**
   * The `RelayAccountMembership.listing` whose health check the relay answered. Unset for an
   * answer kept from an earlier listing, or kept after a check that failed: it shows, but
   * decides nothing.
   */
  readonly answeredListing?: number;
}

/** The environments the signed-in T3 Connect account lists, apart from their health. */
export interface RelayAccountMembership {
  readonly accountId: string;
  readonly records: ReadonlyArray<RelayClientEnvironmentRecord>;
  /** The `RelayEnvironmentDiscoveryState.listing` these records answer. */
  readonly listing: number;
  /** False once a later refresh failed or ran offline: the records are the last good ones. */
  readonly fresh: boolean;
  /** When the relay answered, in epoch milliseconds. */
  readonly listedAt: number;
}

export interface RelayEnvironmentDiscoveryState {
  /** None until a listing for the signed-in account succeeds; cleared on sign-out or account change. */
  readonly membership: Option.Option<RelayAccountMembership>;
  /** Health for each membership record. */
  readonly environments: ReadonlyMap<string, RelayDiscoveredEnvironment>;
  /** Counts list requests. It changes just before each request goes out. */
  readonly listing: number;
  readonly refreshing: boolean;
  readonly offline: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export class RelayEnvironmentDiscovery extends Context.Service<
  RelayEnvironmentDiscovery,
  {
    readonly state: SubscriptionRef.SubscriptionRef<RelayEnvironmentDiscoveryState>;
    /** Requests made before a list request goes out share it. */
    readonly refresh: Effect.Effect<void>;
    /**
     * Environments switched off on this client. They get no health check, and one switched back on
     * is checked again without listing the account.
     */
    readonly setSwitchedOff: (environmentIds: ReadonlySet<string>) => Effect.Effect<void>;
    /**
     * Refreshes unless no list request is needed: one is already out, or the signed-in account's
     * fresh listing is younger than `maxAgeMs`.
     */
    readonly revalidate: (maxAgeMs: number) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/discovery/RelayEnvironmentDiscovery") {}

export const EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE: RelayEnvironmentDiscoveryState = {
  membership: Option.none(),
  environments: new Map(),
  listing: 0,
  refreshing: false,
  offline: false,
  error: Option.none(),
};

export type RelayEnvironmentRegistration = "registered" | "unregistered" | "unknown";

export function relayEnvironmentRegistration(
  state: RelayEnvironmentDiscoveryState,
  environmentId: string,
): RelayEnvironmentRegistration {
  if (state.environments.has(environmentId)) return "registered";
  return Option.getOrUndefined(state.membership)?.fresh === true ? "unregistered" : "unknown";
}

/**
 * The relay checks and connects only managed tunnels (`validateManagedEndpoint`), so any other row,
 * such as a host that only publishes agent activity, has no T3 Connect route.
 */
export function isRelayConnectable(environment: RelayClientEnvironmentRecord): boolean {
  return environment.endpoint.providerKind === "cloudflare_tunnel";
}

/**
 * The account rows to offer for adding over T3 Connect: rows not saved here with a T3 Connect
 * route, and only those the relay can dial. Discovery itself keeps every row.
 */
export function addableRelayEnvironments(
  environments: ReadonlyMap<string, RelayDiscoveredEnvironment>,
  savedWithRelay: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<RelayDiscoveredEnvironment> {
  return [...environments.values()].filter(
    ({ environment }) =>
      !savedWithRelay(environment.environmentId) && isRelayConnectable(environment),
  );
}

function sameEndpoint(
  left: RelayClientEnvironmentRecord["endpoint"],
  right: RelayClientEnvironmentRecord["endpoint"],
): boolean {
  return (
    left.httpBaseUrl === right.httpBaseUrl &&
    left.wsBaseUrl === right.wsBaseUrl &&
    left.providerKind === right.providerKind
  );
}

function checkedRow(
  environment: RelayClientEnvironmentRecord,
  status: RelayEnvironmentStatusResponse,
): RelayDiscoveredEnvironment {
  const live = status.descriptor;
  return {
    // T3 Connect keeps the name from the last link; the host's signed answer has its current one.
    environment: live === undefined ? environment : { ...environment, label: live.label },
    availability: status.status,
    status: Option.some(status),
    error: Option.none(),
  };
}

function listedRow(
  environment: RelayClientEnvironmentRecord,
  previous: RelayDiscoveredEnvironment | undefined,
  checked: boolean,
): RelayDiscoveredEnvironment {
  // A recheck keeps the last answer for the same endpoint until the new one arrives.
  const status =
    checked &&
    previous !== undefined &&
    sameEndpoint(previous.environment.endpoint, environment.endpoint)
      ? Option.getOrUndefined(previous.status)
      : undefined;
  if (status !== undefined) return checkedRow(environment, status);
  return {
    environment,
    availability: checked ? "checking" : "unchecked",
    status: Option.none(),
    error: Option.none(),
  };
}

function markStale(state: RelayEnvironmentDiscoveryState): RelayEnvironmentDiscoveryState {
  return {
    ...state,
    membership: Option.map(state.membership, (membership) => ({ ...membership, fresh: false })),
  };
}

function validateStatus(
  environment: RelayClientEnvironmentRecord,
  status: RelayEnvironmentStatusResponse,
): Effect.Effect<RelayEnvironmentStatusResponse, ConnectionAttemptError> {
  if (status.environmentId !== environment.environmentId) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Relay returned status for a different environment.")),
      }),
    );
  }
  if (!sameEndpoint(status.endpoint, environment.endpoint)) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Relay returned status for a different environment endpoint.")),
      }),
    );
  }
  if (
    status.descriptor !== undefined &&
    status.descriptor.environmentId !== environment.environmentId
  ) {
    return Effect.fail(
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Relay returned a descriptor for a different environment.")),
      }),
    );
  }
  return Effect.succeed(status);
}

/** @public */
export const make = Effect.fn("RelayEnvironmentDiscovery.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  const refreshLock = yield* Semaphore.make(1);
  const foregroundCheckLock = yield* Semaphore.make(1);
  const registrationCheckRequested = yield* Ref.make(false);
  // The strongest refresh asked for since the last list request went out.
  const pendingRefresh = yield* Ref.make<"none" | "background" | "explicit">("none");
  // Whether the running refresh shows its failure; a joined explicit request upgrades it.
  const reportsFailure = yield* Ref.make(false);
  const hasRefreshed = yield* Ref.make(false);
  const accountGeneration = yield* Ref.make(0);
  const activeAccountId = yield* Ref.make<Option.Option<string>>(Option.none());
  const refreshGeneration = yield* Ref.make(0);
  const listingCount = yield* Ref.make(0);
  const listInFlight = yield* Ref.make<"idle" | "background" | "explicit">("idle");
  const switchedOff = yield* Ref.make<ReadonlySet<string>>(new Set());
  const offlineReportFingerprints = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  // Counts offline notices, so a list request out during one is never fresh.
  const offlineNotices = yield* Ref.make(0);

  const shouldCheck = (environment: RelayClientEnvironmentRecord, off: ReadonlySet<string>) =>
    isRelayConnectable(environment) && !off.has(environment.environmentId);

  const clearOfflineReport = Effect.fn("RelayEnvironmentDiscovery.clearOfflineReport")(function* (
    environmentId: string,
  ) {
    yield* Ref.update(offlineReportFingerprints, (current) => {
      if (!current.has(environmentId)) {
        return current;
      }
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });
  });

  const applyCheck = Effect.fn("RelayEnvironmentDiscovery.applyCheck")(function* (
    generation: number,
    listing: number,
    environment: RelayClientEnvironmentRecord,
    answer: (existing: RelayDiscoveredEnvironment) => RelayDiscoveredEnvironment,
  ) {
    if ((yield* Ref.get(accountGeneration)) !== generation) {
      return;
    }
    const environmentId = environment.environmentId;
    const off = yield* Ref.get(switchedOff);
    yield* SubscriptionRef.update(state, (current) => {
      const existing = current.environments.get(environmentId);
      // A late answer for an older listing or another endpoint is dropped, and one for a row
      // switched off since leaves it unchecked.
      if (
        Option.getOrUndefined(current.membership)?.listing !== listing ||
        existing === undefined ||
        existing.availability === "unchecked" ||
        !sameEndpoint(existing.environment.endpoint, environment.endpoint)
      ) {
        return current;
      }
      const environments = new Map(current.environments);
      environments.set(
        environmentId,
        off.has(environmentId) ? listedRow(environment, undefined, false) : answer(existing),
      );
      return { ...current, environments };
    });
  });

  const checkStatus = Effect.fn("RelayEnvironmentDiscovery.checkStatus")(function* (
    generation: number,
    listing: number,
    clerkToken: string,
    environment: RelayClientEnvironmentRecord,
  ) {
    // Switched off after its listing started, or while the request is authorized: none goes
    // out, and the failed call leaves the row unchecked.
    const stillWanted = Ref.get(switchedOff).pipe(
      Effect.map((off) => !off.has(environment.environmentId)),
    );
    if (!(yield* stillWanted)) {
      return;
    }
    const result = yield* relay
      .getEnvironmentStatus({
        clerkToken,
        scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
        environmentId: environment.environmentId,
        stillWanted,
      })
      .pipe(
        Effect.mapError(mapManagedRelayError),
        Effect.flatMap((status) => validateStatus(environment, status)),
        Effect.result,
      );

    if (result._tag === "Success") {
      if (result.success.status === "offline") {
        const fingerprint = `${result.success.endpoint.httpBaseUrl}\n${result.success.error ?? ""}`;
        const shouldReport = yield* Ref.modify(offlineReportFingerprints, (current) => {
          if (current.get(environment.environmentId) === fingerprint) {
            return [false, current];
          }
          return [true, new Map(current).set(environment.environmentId, fingerprint)];
        });
        if (shouldReport) {
          yield* Effect.logWarning("Relay environment health check reported offline", {
            environmentId: result.success.environmentId,
            endpoint: result.success.endpoint.httpBaseUrl,
            message: result.success.error,
            traceId: result.success.traceId,
          });
        }
      } else {
        yield* clearOfflineReport(environment.environmentId);
      }
      const status = result.success;
      yield* applyCheck(generation, listing, environment, () => ({
        ...checkedRow(environment, status),
        answeredListing: listing,
      }));
      return;
    }

    yield* clearOfflineReport(environment.environmentId);
    // A failed check is no answer. It keeps the last answer for this endpoint on show, such as
    // an incompatible host, without making it current.
    yield* applyCheck(generation, listing, environment, (existing) => ({
      environment,
      availability: "error",
      status: existing.status,
      error: Option.some(result.failure),
    }));
  });

  const list = Effect.fn("RelayEnvironmentDiscovery.list")(
    function* () {
      yield* Ref.set(hasRefreshed, true);
      // A list request sent after this refresh was requested already answered it.
      const pending = yield* Ref.get(pendingRefresh);
      if (pending === "none") {
        return;
      }
      yield* Ref.set(reportsFailure, pending === "explicit");
      if ((yield* connectivity.status) === "offline") {
        yield* SubscriptionRef.update(state, (current) => ({
          ...markStale(current),
          refreshing: false,
          offline: true,
        }));
        return;
      }

      let generation = yield* Ref.get(accountGeneration);
      yield* Ref.set(refreshGeneration, generation);
      // A background check keeps loaded rows on screen without a refreshing state.
      const shown = pending === "explicit";
      yield* SubscriptionRef.updateSome(state, (current) =>
        current.refreshing === shown && !current.offline
          ? Option.none()
          : Option.some({ ...current, refreshing: shown, offline: false }),
      );

      // Sign-out triggers credentials-changed refreshes and must settle to an empty list, and a
      // token read while the account changed may belong to either account.
      const identity = yield* session.identity;
      const tokenResult = yield* Effect.result(session.clerkToken);
      const accountId = Option.getOrUndefined(identity)?.accountId;
      if (
        accountId === undefined ||
        Option.getOrUndefined(yield* session.identity)?.accountId !== accountId
      ) {
        if ((yield* Ref.get(accountGeneration)) === generation) {
          yield* SubscriptionRef.set(state, EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
        }
        return;
      }
      // The same account failing to get a token is a failed refresh: its last rows stay.
      if (tokenResult._tag === "Failure") {
        return yield* tokenResult.failure;
      }
      const clerkToken = tokenResult.success;
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      const previousAccountId = yield* Ref.get(activeAccountId);
      if (Option.isSome(previousAccountId) && previousAccountId.value !== accountId) {
        generation = yield* Ref.updateAndGet(accountGeneration, (current) => current + 1);
        yield* Ref.set(refreshGeneration, generation);
        yield* SubscriptionRef.set(state, {
          ...EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          refreshing: true,
        });
      }
      yield* Ref.set(activeAccountId, Option.some(accountId));

      // An explicit request made while this one read its token rides on this listing.
      if ((yield* Ref.getAndSet(pendingRefresh, "none")) === "explicit") {
        yield* Ref.set(reportsFailure, true);
      }
      const explicit = yield* Ref.get(reportsFailure);
      const listing = yield* Ref.updateAndGet(listingCount, (current) => current + 1);
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        listing,
        refreshing: current.refreshing || explicit,
        error: Option.none(),
      }));
      yield* Ref.set(listInFlight, explicit ? "explicit" : "background");
      const noticesAtDispatch = yield* Ref.get(offlineNotices);
      const listed = yield* relay.listEnvironments({ clerkToken }).pipe(
        Effect.mapError(mapManagedRelayError),
        Effect.exit,
        Effect.onInterrupt(() => Ref.set(listInFlight, "idle")),
      );
      // `revalidate` may have joined this listing while it was out.
      if ((yield* Ref.getAndSet(listInFlight, "idle")) === "explicit") {
        yield* Ref.set(reportsFailure, true);
      }
      const records = yield* listed;
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      const listedAt = yield* clock.currentTimeMillis;
      const off = yield* Ref.get(switchedOff);
      // An answer to a request that was out during an offline notice updates the rows but cannot
      // vouch for them, even back online: only a request sent after connectivity returned can.
      const outWhileOffline = (yield* Ref.get(offlineNotices)) !== noticesAtDispatch;
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        membership: Option.some({
          accountId,
          records,
          listing,
          fresh: !current.offline && !outWhileOffline,
          listedAt,
        }),
        environments: new Map(
          records.map((environment) => [
            environment.environmentId,
            listedRow(
              environment,
              current.environments.get(environment.environmentId),
              shouldCheck(environment, off),
            ),
          ]),
        ),
      }));

      yield* Effect.forEach(
        records.filter((environment) => shouldCheck(environment, off)),
        (environment) => checkStatus(generation, listing, clerkToken, environment),
        { concurrency: "unbounded", discard: true },
      );
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      yield* SubscriptionRef.updateSome(state, (current) =>
        current.refreshing ? Option.some({ ...current, refreshing: false }) : Option.none(),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const reports = yield* Ref.get(reportsFailure);
            if (!reports) {
              yield* Effect.logDebug("Relay foreground registration check failed", { error });
            }
            const generation = yield* Ref.get(refreshGeneration);
            if ((yield* Ref.get(accountGeneration)) !== generation) {
              return;
            }
            yield* SubscriptionRef.update(state, (current) => ({
              ...markStale(current),
              refreshing: false,
              error: reports ? Option.some(error) : current.error,
            }));
          }),
        ),
      ),
  );

  const refreshWith = (intent: "background" | "explicit") =>
    Ref.update(pendingRefresh, (current) => (current === "explicit" ? current : intent)).pipe(
      Effect.andThen(refreshLock.withPermits(1)(list())),
    );
  const refresh = refreshWith("explicit");

  const revalidate = Effect.fn("RelayEnvironmentDiscovery.revalidate")(function* (
    maxAgeMs: number,
  ) {
    const current = yield* SubscriptionRef.get(state);
    if (current.refreshing) {
      return;
    }
    // A background listing already out answers this too, and now shows its failure.
    const joined = yield* Ref.modify(listInFlight, (inFlight) =>
      inFlight === "background" ? [true, "explicit" as const] : [inFlight !== "idle", inFlight],
    );
    if (joined) {
      return yield* refreshLock.withPermits(1)(Effect.void);
    }
    const membership = Option.getOrUndefined(current.membership);
    const accountId = Option.getOrUndefined(yield* session.identity)?.accountId;
    if (
      membership?.fresh === true &&
      membership.accountId === accountId &&
      (yield* clock.currentTimeMillis) - membership.listedAt < maxAgeMs
    ) {
      return;
    }
    yield* refresh;
  });

  const checkSwitchedOn = (environmentIds: ReadonlySet<string>) =>
    refreshLock
      .withPermits(1)(
        Effect.gen(function* () {
          const generation = yield* Ref.get(accountGeneration);
          const off = yield* Ref.get(switchedOff);
          const current = yield* SubscriptionRef.get(state);
          const membership = Option.getOrUndefined(current.membership);
          if (membership === undefined || (yield* connectivity.status) === "offline") {
            return;
          }
          const records = membership.records.filter(
            (environment) =>
              environmentIds.has(environment.environmentId) &&
              shouldCheck(environment, off) &&
              current.environments.get(environment.environmentId)?.availability === "unchecked",
          );
          if (records.length === 0) {
            return;
          }
          const clerkToken = yield* session.clerkToken;
          if ((yield* Ref.get(accountGeneration)) !== generation) {
            return;
          }
          // A row switched off again while the token was read gets no check.
          const offNow = yield* Ref.get(switchedOff);
          const toCheck = records.filter((environment) => !offNow.has(environment.environmentId));
          if (toCheck.length === 0) {
            return;
          }
          yield* SubscriptionRef.update(state, (latest) => {
            if (Option.getOrUndefined(latest.membership)?.listing !== membership.listing) {
              return latest;
            }
            const environments = new Map(latest.environments);
            for (const environment of toCheck) {
              environments.set(environment.environmentId, listedRow(environment, undefined, true));
            }
            return { ...latest, environments };
          });
          yield* Effect.forEach(
            toCheck,
            (environment) => checkStatus(generation, membership.listing, clerkToken, environment),
            { concurrency: "unbounded", discard: true },
          );
        }),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logDebug("Could not check a T3 Connect environment switched back on", { error }),
        ),
      );

  const setSwitchedOff = Effect.fn("RelayEnvironmentDiscovery.setSwitchedOff")(function* (
    environmentIds: ReadonlySet<string>,
  ) {
    const previous = yield* Ref.getAndSet(switchedOff, environmentIds);
    const switchedOn = new Set([...previous].filter((id) => !environmentIds.has(id)));
    const newlyOff = [...environmentIds].filter((id) => !previous.has(id));
    const current = yield* SubscriptionRef.get(state);
    if (
      newlyOff.some(
        (id) => (current.environments.get(id)?.availability ?? "unchecked") !== "unchecked",
      )
    ) {
      yield* SubscriptionRef.update(state, (latest) => {
        const records = Option.getOrUndefined(latest.membership)?.records ?? [];
        const environments = new Map(latest.environments);
        for (const environment of records) {
          if (newlyOff.includes(environment.environmentId)) {
            environments.set(environment.environmentId, listedRow(environment, undefined, false));
          }
        }
        return { ...latest, environments };
      });
    }
    if (switchedOn.size > 0) {
      yield* checkSwitchedOn(switchedOn).pipe(Effect.forkIn(scope));
    }
  });

  // One listing answers both whether the account's registrations changed and whether a host was
  // updated meanwhile, so foregrounding keeps unchanged rows and rechecks their statuses.
  const checkRegistrations = Effect.fn("RelayEnvironmentDiscovery.checkRegistrations")(
    function* () {
      if (
        !(yield* Ref.get(hasRefreshed)) ||
        (yield* connectivity.status) === "offline" ||
        Option.isNone(yield* session.identity)
      ) {
        return;
      }
      const current = yield* SubscriptionRef.get(state);
      // Only a check over loaded rows runs in the background; one that may fill an empty or
      // failed list shows its progress and failure.
      yield* refreshWith(
        Option.isNone(current.error) && Option.isSome(current.membership)
          ? "background"
          : "explicit",
      );
    },
  );
  // A wakeup during a running check is answered by one more check once that one finishes.
  const requestRegistrationCheck = Ref.set(registrationCheckRequested, true).pipe(
    Effect.andThen(
      foregroundCheckLock.withPermitsIfAvailable(1)(
        Effect.gen(function* () {
          while (yield* Ref.getAndSet(registrationCheckRequested, false)) {
            yield* checkRegistrations();
          }
        }),
      ),
    ),
  );

  yield* connectivity.changes.pipe(
    Stream.changes,
    Stream.runForEach((networkStatus) =>
      networkStatus === "offline"
        ? Ref.update(offlineNotices, (count) => count + 1).pipe(
            Effect.andThen(
              SubscriptionRef.update(state, (current) => ({
                ...markStale(current),
                refreshing: false,
                offline: true,
              })),
            ),
          )
        : // The refresh runs on its own, so an offline notice during it is applied at once and a
          // list answer that lands after it stays stale.
          SubscriptionRef.updateSome(state, (current) =>
            current.offline ? Option.some({ ...current, offline: false }) : Option.none(),
          ).pipe(
            Effect.andThen(Ref.get(hasRefreshed)),
            Effect.flatMap((shouldRefresh) =>
              shouldRefresh ? refresh.pipe(Effect.forkIn(scope), Effect.asVoid) : Effect.void,
            ),
          ),
    ),
    Effect.forkScoped,
  );
  yield* wakeups.changes.pipe(
    Stream.runForEach((reason) =>
      reason === "credentials-changed"
        ? Effect.gen(function* () {
            yield* Ref.update(accountGeneration, (current) => current + 1);
            yield* Ref.set(activeAccountId, Option.none());
            yield* Ref.set(offlineReportFingerprints, new Map());
            yield* SubscriptionRef.set(state, EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
            yield* refresh.pipe(Effect.forkScoped);
          })
        : ConnectionWakeups.shouldRelistAccountAfterWakeup(reason)
          ? requestRegistrationCheck.pipe(Effect.forkScoped)
          : Effect.void,
    ),
    Effect.forkScoped,
  );

  return RelayEnvironmentDiscovery.of({ state, refresh, setSwitchedOff, revalidate });
});

export const layer = Layer.effect(RelayEnvironmentDiscovery, make());
