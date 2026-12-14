import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentStatusResponse,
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
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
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

const FOCUS_RECHECK_COOLDOWN_MS = 30_000;

/** @public */
export const make = Effect.fn("RelayEnvironmentDiscovery.make")(function* () {
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const session = yield* ClientCapabilities.CloudSession;
  const connectivity = yield* Connectivity.Connectivity;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const state = yield* SubscriptionRef.make(EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
  const refreshLock = yield* Semaphore.make(1);
  const foregroundCheckLock = yield* Semaphore.make(1);
  const registrationCheckRequested = yield* Ref.make(false);
  const lastRegistrationCheckAtMs = yield* Ref.make<Option.Option<number>>(Option.none());
  const focusSequence = yield* Ref.make(0);
  const coveredFocusSequence = yield* Ref.make(0);
  const focusTrailingCheckScheduled = yield* Ref.make(false);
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

  const markRegistrationsChecked = Effect.fn("RelayEnvironmentDiscovery.markRegistrationsChecked")(
    function* (generation: number) {
      if ((yield* Ref.get(accountGeneration)) !== generation) {
        return;
      }
      const current = yield* SubscriptionRef.get(state);
      const hasFailedStatus = Array.from(current.environments.values()).some(
        (entry) => entry.availability === "error",
      );
      if (hasFailedStatus || Option.isSome(current.error)) {
        yield* Ref.set(lastRegistrationCheckAtMs, Option.none());
        return;
      }
      yield* Ref.set(lastRegistrationCheckAtMs, Option.some(yield* Clock.currentTimeMillis));
    },
  );

  // A list request answers every focus before it; later focuses still need their own check.
  const coverFocusesBeforeList = Ref.get(focusSequence).pipe(
    Effect.flatMap((sequence) => Ref.set(coveredFocusSequence, sequence)),
  );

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
      yield* SubscriptionRef.set(state, {
        environments: new Map(),
        listed: false,
        refreshing: true,
        offline: false,
        error: Option.none(),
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
          yield* Ref.set(lastRegistrationCheckAtMs, Option.none());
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

      yield* coverFocusesBeforeList;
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
      yield* markRegistrationsChecked(generation);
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
          yield* Ref.set(lastRegistrationCheckAtMs, Option.none());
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
      yield* coverFocusesBeforeList;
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
          ).pipe(Effect.andThen(markRegistrationsChecked(generation))),
        );
      }
      yield* refresh;
    },
    Effect.catch((error) =>
      Ref.set(lastRegistrationCheckAtMs, Option.none()).pipe(
        Effect.andThen(Effect.logDebug("Relay foreground registration check failed", { error })),
      ),
    ),
  );
  const focusCooldownRemainingMs = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(state);
    const last = yield* Ref.get(lastRegistrationCheckAtMs);
    if (!current.listed || Option.isSome(current.error) || Option.isNone(last)) {
      return 0;
    }
    const elapsed = (yield* Clock.currentTimeMillis) - last.value;
    return elapsed < 0 ? 0 : Math.max(0, FOCUS_RECHECK_COOLDOWN_MS - elapsed);
  });

  // Wakeups are recorded before taking the lock, and the holder answers every one before it
  // releases, so none is lost to a running check. Window focus fires on every alt-tab and right
  // after visibilitychange: within the cooldown its checks coalesce into one trailing check.
  const runForegroundChecks: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    let focusChecked = false;
    while (true) {
      if (yield* Ref.getAndSet(registrationCheckRequested, false)) {
        yield* checkRegistrations();
        continue;
      }
      const sequence = yield* Ref.get(focusSequence);
      if (sequence <= (yield* Ref.get(coveredFocusSequence))) {
        return;
      }
      const remaining = yield* focusCooldownRemainingMs;
      if (remaining === 0) {
        // A focus check that could not list (offline, signed out, failed) waits for the next wakeup.
        if (focusChecked) {
          yield* Ref.set(coveredFocusSequence, sequence);
          return;
        }
        focusChecked = true;
        yield* checkRegistrations();
        continue;
      }
      if (!(yield* Ref.getAndSet(focusTrailingCheckScheduled, true))) {
        yield* Effect.sleep(remaining).pipe(
          Effect.andThen(Ref.set(focusTrailingCheckScheduled, false)),
          Effect.andThen(Effect.suspend(() => requestForegroundChecks)),
          Effect.forkScoped,
        );
      }
      return;
    }
  });
  const requestForegroundChecks =
    foregroundCheckLock.withPermitsIfAvailable(1)(runForegroundChecks);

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
            yield* Ref.set(lastRegistrationCheckAtMs, Option.none());
            yield* Ref.set(offlineReportFingerprints, new Map());
            yield* SubscriptionRef.set(state, EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE);
            yield* refresh.pipe(Effect.forkScoped);
          })
        : reason === "application-focused"
          ? Ref.update(focusSequence, (current) => current + 1).pipe(
              Effect.andThen(requestForegroundChecks.pipe(Effect.forkScoped)),
            )
          : ConnectionWakeups.shouldRelistAccountAfterWakeup(reason)
            ? Ref.set(registrationCheckRequested, true).pipe(
                Effect.andThen(requestForegroundChecks.pipe(Effect.forkScoped)),
              )
            : Effect.void,
    ),
    Effect.forkScoped,
  );

  return RelayEnvironmentDiscovery.of({ state, refresh });
});

export const layer = Layer.effect(RelayEnvironmentDiscovery, make());
