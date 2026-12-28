import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
  RelayPresenceState,
} from "@t3tools/contracts/relay";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
} from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ManagedRelay from "./managedRelay.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Connectivity from "../connection/connectivity.ts";
import { mapManagedRelayError } from "../connection/errors.ts";
import { ConnectionBlockedError, type ConnectionAttemptError } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";

export type RelayEnvironmentAvailability = "checking" | "online" | "offline" | "error";

export interface RelayDiscoveredEnvironment {
  readonly environment: RelayClientEnvironmentRecord;
  readonly availability: RelayEnvironmentAvailability;
  readonly status: Option.Option<RelayEnvironmentStatusResponse>;
  readonly error: Option.Option<ConnectionAttemptError>;
}

export interface RelayEnvironmentDiscoveryState {
  readonly environments: ReadonlyMap<string, RelayDiscoveredEnvironment>;
  // Only a loaded account list distinguishes a missing registration from an unknown one.
  readonly listed: boolean;
  readonly refreshing: boolean;
  readonly offline: boolean;
  readonly error: Option.Option<ConnectionAttemptError>;
  // Captured when the refresh starts, before reading credentials or listing.
  readonly relayGeneration?: number;
}

export class RelayEnvironmentDiscovery extends Context.Service<
  RelayEnvironmentDiscovery,
  {
    readonly state: SubscriptionRef.SubscriptionRef<RelayEnvironmentDiscoveryState>;
    readonly refresh: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/relay/discovery/RelayEnvironmentDiscovery") {}

export const EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE: RelayEnvironmentDiscoveryState = {
  environments: new Map(),
  listed: false,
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
  return state.listed ? "unregistered" : "unknown";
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
  if (
    status.endpoint.httpBaseUrl !== environment.endpoint.httpBaseUrl ||
    status.endpoint.wsBaseUrl !== environment.endpoint.wsBaseUrl ||
    status.endpoint.providerKind !== environment.endpoint.providerKind
  ) {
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

const relayAccountId = Effect.fn("clientRuntime.discovery.relayAccountId")(function* (
  clerkToken: string,
) {
  const claims = yield* decodeRelayJwt(clerkToken).pipe(Effect.option);
  const sub = Option.isSome(claims) ? claims.value.sub : undefined;
  return typeof sub === "string" && sub.length > 0 ? Option.some(sub) : Option.none<string>();
});

const FOCUS_CHECK_COOLDOWN_MS = 30_000;
/** While presence reports every change, focus asks only this rarely, in case it missed one. */
const PRESENCE_FOCUS_CHECK_MS = 15 * 60_000;
// A host connects to presence before its tunnel is up, and leaves before the tunnel is gone.
const PRESENCE_CHECKS = 3;
const PRESENCE_CHECK_INTERVAL = "10 seconds";

const presenceOf = (presence: RelayPresenceState, environmentId: string) =>
  presence.online.includes(environmentId)
    ? "online"
    : presence.offline.includes(environmentId)
      ? "offline"
      : undefined;

export interface RelayEnvironmentDiscoveryOptions {
  readonly readRelayGeneration?: Effect.Effect<number>;
  /** What T3 Connect says about the account's hosts, or null while it says nothing. */
  readonly presence?: SubscriptionRef.SubscriptionRef<RelayPresenceState | null>;
}

/** @public */
export const make = Effect.fn("RelayEnvironmentDiscovery.make")(function* (
  options?: RelayEnvironmentDiscoveryOptions,
) {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  const scope = yield* Effect.scope;
  const refreshLock = yield* Semaphore.make(1);
  const foregroundCheckLock = yield* Semaphore.make(1);
  const registrationCheckRequested = yield* Ref.make(false);
  const focusCheckRequested = yield* Ref.make(false);
  const focusCooldownEndsAtMs = yield* Ref.make(0);
  const focusCheckScheduled = yield* Ref.make(false);
  const presenceSufficesUntilMs = yield* Ref.make(0);
  const hasRefreshed = yield* Ref.make(false);
  const accountGeneration = yield* Ref.make(0);
  const activeAccountId = yield* Ref.make<Option.Option<string>>(Option.none());
  const refreshGeneration = yield* Ref.make(0);
  const offlineReportFingerprints = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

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

  const updateEnvironment = Effect.fn("RelayEnvironmentDiscovery.updateEnvironment")(function* (
    generation: number,
    environmentId: string,
    update: (current: RelayDiscoveredEnvironment) => RelayDiscoveredEnvironment,
  ) {
    if ((yield* Ref.get(accountGeneration)) !== generation) {
      return;
    }
    yield* SubscriptionRef.update(state, (current) => {
      const entry = current.environments.get(environmentId);
      if (entry === undefined) {
        return current;
      }
      const environments = new Map(current.environments);
      environments.set(environmentId, update(entry));
      return { ...current, environments };
    });
  });

  const refreshStatus = Effect.fn("RelayEnvironmentDiscovery.refreshStatus")(function* (
    generation: number,
    clerkToken: string,
    environment: RelayClientEnvironmentRecord,
  ) {
    const result = yield* relay
      .getEnvironmentStatus({
        clerkToken,
        scopes: [RelayEnvironmentStatusScope, RelayEnvironmentConnectScope],
        environmentId: environment.environmentId,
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
      const live = result.success.descriptor;
      yield* updateEnvironment(generation, environment.environmentId, (current) => ({
        ...current,
        // T3 Connect keeps the name from the last link; the host's signed answer has its current one.
        environment: live === undefined ? environment : { ...environment, label: live.label },
        availability: result.success.status,
        status: Option.some(result.success),
        error: Option.none(),
      }));
      return;
    }

    yield* clearOfflineReport(environment.environmentId);
    yield* updateEnvironment(generation, environment.environmentId, (current) => ({
      ...current,
      availability: "error",
      error: Option.some(result.failure),
    }));
  });

  // A list request answers every focus before it; a later one still needs its own check. The
  // cooldown is dropped here so that only a check that finishes cleanly starts the next one.
  // So is what presence spares: if this list fails, the change it was for is still unknown.
  const beginList = Ref.set(focusCheckRequested, false).pipe(
    Effect.andThen(Ref.set(focusCooldownEndsAtMs, 0)),
    Effect.andThen(Ref.set(presenceSufficesUntilMs, 0)),
  );

  // A failed status lookup leaves the cooldown off, so the next focus retries it at once.
  const startFocusCooldown = Effect.fn("RelayEnvironmentDiscovery.startFocusCooldown")(function* (
    generation: number,
  ) {
    if ((yield* Ref.get(accountGeneration)) !== generation) {
      return;
    }
    for (const entry of (yield* SubscriptionRef.get(state)).environments.values()) {
      if (entry.availability === "error") {
        return;
      }
    }
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.set(focusCooldownEndsAtMs, now + FOCUS_CHECK_COOLDOWN_MS);
    yield* Ref.set(
      presenceSufficesUntilMs,
      now + PRESENCE_FOCUS_CHECK_MS * (1 + (yield* Random.next)),
    );
  });

  // Hosts too old for presence, or that disagree with it, still need asking.
  const presenceSuffices = Effect.gen(function* () {
    if (options?.presence === undefined) return false;
    const presence = yield* SubscriptionRef.get(options.presence);
    const current = yield* SubscriptionRef.get(state);
    return (
      presence !== null &&
      current.listed &&
      Option.isNone(current.error) &&
      (yield* Clock.currentTimeMillis) < (yield* Ref.get(presenceSufficesUntilMs)) &&
      [...current.environments].every(
        ([environmentId, entry]) => entry.availability === presenceOf(presence, environmentId),
      )
    );
  });

  const refresh = refreshLock.withPermits(1)(
    Effect.gen(function* () {
      yield* Ref.set(hasRefreshed, true);
      if ((yield* connectivity.status) === "offline") {
        yield* SubscriptionRef.update(state, (current) => ({
          ...current,
          refreshing: false,
          offline: true,
        }));
        return;
      }

      let generation = yield* Ref.get(accountGeneration);
      yield* Ref.set(refreshGeneration, generation);
      const listingRelayGeneration =
        options?.readRelayGeneration === undefined ? undefined : yield* options.readRelayGeneration;
      yield* SubscriptionRef.set(state, {
        environments: new Map(),
        listed: false,
        refreshing: true,
        offline: false,
        error: Option.none(),
        ...(listingRelayGeneration === undefined
          ? {}
          : { relayGeneration: listingRelayGeneration }),
      });

      // Sign-out triggers credentials-changed refreshes and must settle to an empty list.
      // Only session-level missing credentials are benign; relay-side auth failures must surface.
      const tokenResult = yield* Effect.result(session.clerkToken);
      if (tokenResult._tag === "Failure") {
        const failure = tokenResult.failure;
        if (failure._tag === "ConnectionBlockedError" && failure.reason === "authentication") {
          if ((yield* Ref.get(accountGeneration)) !== generation) {
            return;
          }
          yield* SubscriptionRef.update(state, (current) => ({
            ...current,
            refreshing: false,
          }));
          return;
        }
        return yield* failure;
      }
      const clerkToken = tokenResult.success;
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      const accountId = yield* relayAccountId(clerkToken);
      const previousAccountId = yield* Ref.get(activeAccountId);
      if (
        Option.isSome(previousAccountId) &&
        (!Option.isSome(accountId) || previousAccountId.value !== accountId.value)
      ) {
        generation = yield* Ref.updateAndGet(accountGeneration, (current) => current + 1);
        yield* Ref.set(refreshGeneration, generation);
      }
      yield* Ref.set(activeAccountId, accountId);

      yield* beginList;
      const environments = yield* relay
        .listEnvironments({ clerkToken })
        .pipe(Effect.mapError(mapManagedRelayError));
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      const next = new Map<string, RelayDiscoveredEnvironment>();
      for (const environment of environments) {
        next.set(environment.environmentId, {
          environment,
          availability: "checking",
          status: Option.none(),
          error: Option.none(),
        });
      }
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        environments: next,
        listed: true,
      }));

      yield* Effect.forEach(
        environments,
        (environment) => refreshStatus(generation, clerkToken, environment),
        {
          concurrency: "unbounded",
          discard: true,
        },
      );
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      yield* startFocusCooldown(generation);
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        refreshing: false,
      }));
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const generation = yield* Ref.get(refreshGeneration);
          if ((yield* Ref.get(accountGeneration)) !== generation) {
            return;
          }
          yield* SubscriptionRef.update(state, (current) => ({
            ...current,
            refreshing: false,
            error: Option.some(error),
          }));
        }),
      ),
    ),
  );

  // Relists only when the account's registrations changed, so foregrounding keeps unchanged rows;
  // their statuses are rechecked in place because a host may have been updated meanwhile.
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
      if (!current.listed || current.refreshing || Option.isSome(current.error)) {
        return yield* refresh;
      }
      const generation = yield* Ref.get(accountGeneration);
      const clerkToken = yield* session.clerkToken;
      yield* beginList;
      const listed = yield* relay.listEnvironments({ clerkToken });
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      const known = (yield* SubscriptionRef.get(state)).environments;
      if (
        listed.length === known.size &&
        listed.every((environment) => known.has(environment.environmentId))
      ) {
        // A refresh already holding the lock checks every status itself; one queued behind
        // this recheck publishes after it, so a late reply never overwrites newer state.
        return yield* refreshLock.withPermitsIfAvailable(1)(
          Effect.forEach(
            listed,
            (environment) => refreshStatus(generation, clerkToken, environment),
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.andThen(startFocusCooldown(generation))),
        );
      }
      yield* refresh;
    },
    Effect.catch((error) =>
      Effect.logDebug("Relay foreground registration check failed", { error }),
    ),
  );
  const focusCooldownRemainingMs = Effect.gen(function* () {
    const remaining = (yield* Ref.get(focusCooldownEndsAtMs)) - (yield* Clock.currentTimeMillis);
    // Capped so a wall clock set backwards cannot hold focus checks off for longer.
    return Math.max(0, Math.min(remaining, FOCUS_CHECK_COOLDOWN_MS));
  });
  // A wakeup during a running check is answered by one more check once that one finishes. Window
  // focus fires on every switch back to the window, so inside the cooldown its checks wait for
  // the cooldown to end and run as one. Each pass takes its request before it checks, so a check
  // that cannot list ends the loop instead of spinning.
  const runRegistrationChecks: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    while (true) {
      if (yield* Ref.getAndSet(registrationCheckRequested, false)) {
        yield* checkRegistrations();
        continue;
      }
      if (!(yield* Ref.get(focusCheckRequested))) {
        return;
      }
      if (yield* presenceSuffices) {
        yield* Ref.set(focusCheckRequested, false);
        return;
      }
      const remaining = yield* focusCooldownRemainingMs;
      if (remaining > 0) {
        if (!(yield* Ref.getAndSet(focusCheckScheduled, true))) {
          yield* Effect.sleep(remaining).pipe(
            Effect.andThen(Ref.set(focusCheckScheduled, false)),
            Effect.andThen(Effect.suspend(() => requestRegistrationChecks)),
            Effect.forkScoped,
          );
        }
        return;
      }
      yield* Ref.set(focusCheckRequested, false);
      yield* checkRegistrations();
    }
  });
  const requestRegistrationChecks =
    foregroundCheckLock.withPermitsIfAvailable(1)(runRegistrationChecks);

  yield* connectivity.changes.pipe(
    Stream.changes,
    Stream.runForEach((networkStatus) =>
      networkStatus === "offline"
        ? SubscriptionRef.update(state, (current) => ({
            ...current,
            refreshing: false,
            offline: true,
          }))
        : Ref.get(hasRefreshed).pipe(
            Effect.flatMap((shouldRefresh) => (shouldRefresh ? refresh : Effect.void)),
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
          ? Ref.set(
              reason === "application-focused" ? focusCheckRequested : registrationCheckRequested,
              true,
            ).pipe(Effect.andThen(requestRegistrationChecks), Effect.forkScoped)
          : Effect.void,
    ),
    Effect.forkScoped,
  );

  if (options?.presence !== undefined) {
    let listVersion: number | undefined;
    const lastPresence = new Map<string, "online" | "offline">();
    const unchecked = new Set<string>();

    const checkHosts = Effect.gen(function* () {
      const generation = yield* Ref.get(accountGeneration);
      const { environments } = yield* SubscriptionRef.get(state);
      const hosts = [...unchecked].flatMap((id) => environments.get(id)?.environment ?? []);
      if (hosts.length === 0) return;
      const clerkToken = yield* session.clerkToken;
      yield* Effect.forEach(hosts, (host) => refreshStatus(generation, clerkToken, host), {
        concurrency: "unbounded",
        discard: true,
      });
      const checked = (yield* SubscriptionRef.get(state)).environments;
      for (const id of unchecked) {
        if (checked.get(id)?.availability === lastPresence.get(id)) unchecked.delete(id);
      }
    }).pipe(
      Effect.catch((error) => Effect.logDebug("Could not check hosts after a change", { error })),
    );

    yield* SubscriptionRef.changes(options.presence).pipe(
      Stream.filter((presence) => presence !== null),
      // A newer message replaces checks that are still waiting. The hosts stay in `unchecked`.
      Stream.switchMap((presence) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            const listChanged = listVersion !== undefined && listVersion !== presence.environments;
            listVersion = presence.environments;
            if (listChanged) {
              yield* Ref.set(registrationCheckRequested, true);
              yield* requestRegistrationChecks.pipe(Effect.forkIn(scope));
            }
            for (const [id, entry] of (yield* SubscriptionRef.get(state)).environments) {
              const now = presenceOf(presence, id);
              if (now === undefined) continue;
              const before = lastPresence.get(id);
              lastPresence.set(id, now);
              const isNews =
                before === undefined
                  ? entry.availability !== "checking" && entry.availability !== now
                  : before !== now;
              if (isNews) unchecked.add(id);
            }
            for (let check = 0; check < PRESENCE_CHECKS && unchecked.size > 0; check += 1) {
              if (check > 0) yield* Effect.sleep(PRESENCE_CHECK_INTERVAL);
              yield* checkHosts;
            }
          }),
        ),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }

  return RelayEnvironmentDiscovery.of({ state, refresh });
});

export const layer = Layer.effect(RelayEnvironmentDiscovery, make());
