import type {
  RelayEnvironmentRoute,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { CloudManagedEndpointRecoveryRequest } from "./ManagedEndpointRuntime.ts";
import { isRelayUnavailable, relayRetryAfterMillis } from "./relayResponse.ts";

// Relinking revoked environments is the user's choice; startup takes no action.
export type ManagedTunnelRegistrationResult =
  | {
      readonly status:
        | "not_linked"
        | "ready"
        | "unavailable"
        | "superseded"
        | "revoked"
        | "tunnel_off";
    }
  | {
      readonly status: "recovery_required";
      readonly config: RelayManagedEndpointRuntimeConfig;
    };

export type ManagedTunnelStartupAction =
  | { readonly action: "none" }
  | { readonly action: "reconcile_link" }
  | {
      readonly action: "request_recovery";
      readonly config: RelayManagedEndpointRuntimeConfig;
    };

export function managedTunnelStartupAction(input: {
  readonly wantsCliLink: boolean;
  readonly registration: ManagedTunnelRegistrationResult;
}): ManagedTunnelStartupAction {
  if (input.registration.status === "recovery_required") {
    return {
      action: "request_recovery",
      config: input.registration.config,
    };
  }
  if (input.wantsCliLink && input.registration.status === "not_linked") {
    return { action: "reconcile_link" };
  }
  return { action: "none" };
}

const MANAGED_TUNNEL_REGISTRATION_RETRY_WINDOW = Duration.minutes(10);

// Back off to minutes and honor Retry-After to avoid adding load to a failing relay.
// Retries must rerun the operation: HttpClient.retryTransient would reuse proofs that
// expire after 60 s or single-use link challenges.
const RELAY_RETRY_MAX_DELAY = Duration.minutes(5);

const relayRetrySchedule = Schedule.exponential("1 second").pipe(
  Schedule.jittered,
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, RELAY_RETRY_MAX_DELAY)),
  ),
  Schedule.modifyDelay(({ duration, input }) => {
    const retryAfterMillis = relayRetryAfterMillis(input);
    return Effect.succeed(
      retryAfterMillis === undefined
        ? duration
        : Duration.max(duration, Duration.millis(retryAfterMillis)),
    );
  }),
);

const windowMillis = Duration.toMillis(MANAGED_TUNNEL_REGISTRATION_RETRY_WINDOW);

/**
 * Retries on the relay schedule. The window closes at the first sleep that
 * would end past it: then `onWindowExhausted` runs, and retrying continues
 * only while `whilePastWindow` holds. One schedule covers both sides, so the
 * relay's Retry-After still holds across the handoff.
 */
const retryAcrossWindow = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly while: (error: E) => boolean;
    readonly whilePastWindow: (error: E) => boolean;
    readonly onWindowExhausted: (error: E) => Effect.Effect<void, never, R>;
  },
) =>
  Effect.suspend(() => {
    let pastWindow = false;
    return effect.pipe(
      Effect.retry({
        while: (error) => (pastWindow ? options.whilePastWindow(error) : options.while(error)),
        schedule: relayRetrySchedule.pipe(
          Schedule.setInputType<E>(),
          Schedule.modifyDelay(({ duration, elapsed, input }) => {
            if (pastWindow || elapsed + Duration.toMillis(duration) < windowMillis) {
              return Effect.succeed(duration);
            }
            pastWindow = true;
            return options.whilePastWindow(input)
              ? options.onWindowExhausted(input).pipe(Effect.as(duration))
              : Effect.fail(input);
          }),
        ),
      }),
    );
  });

export const retryManagedTunnelRegistration = <A, E, R>(
  registration: Effect.Effect<A, E, R>,
  isRetryable: (error: E) => boolean,
  onRetryWindowExhausted?: Effect.Effect<void, never, R>,
) =>
  retryAcrossWindow(registration, {
    while: isRetryable,
    whilePastWindow: onRetryWindowExhausted === undefined ? () => false : isRetryable,
    onWindowExhausted: () => onRetryWindowExhausted ?? Effect.void,
  });

/**
 * Relinks a desired link at startup. Past the retry window it keeps going only
 * while the relay itself is unavailable: a headless host has nobody to restart
 * it once the relay recovers, but a local failure (cloudflared that cannot run)
 * would otherwise relink, and provision a tunnel, forever.
 */
export const retryDesiredLinkReconcile = <A, E, R>(
  reconcile: Effect.Effect<A, E, R>,
  isRetryable: (error: E) => boolean,
  onRetryWindowExhausted: (error: E) => Effect.Effect<void, never, R>,
) =>
  retryAcrossWindow(reconcile, {
    while: isRetryable,
    whilePastWindow: isRelayUnavailable,
    onWindowExhausted: onRetryWindowExhausted,
  });

// Every managed host shares one relay, so a host stuck in a bad loop must not
// turn into a fleet-wide request storm.
const MANAGED_TUNNEL_RECOVERY_COOLDOWN = Duration.minutes(2);

// Retries inside one recovery, while the relay keeps failing, stay at least a
// cooldown apart. They do not grow the cooldown: only a new request does.
const managedTunnelRecoveryRetrySchedule = relayRetrySchedule.pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.max(duration, MANAGED_TUNNEL_RECOVERY_COOLDOWN)),
  ),
);
const MANAGED_TUNNEL_RECOVERY_MAX_COOLDOWN = Duration.minutes(30);
// A recovery that fixed the tunnel stops the runtime asking for another, so a
// request this long after the cooldown means the previous one worked.
const MANAGED_TUNNEL_RECOVERY_SETTLED_AFTER = Duration.minutes(10);

/**
 * Recovery can only replace the relay-side tunnel. When the connector keeps
 * failing for local reasons (no network, a firewall), the runtime keeps asking
 * and recovery cannot help, so each request that follows right after a
 * recovery doubles the wait, up to 30 minutes.
 */
function nextManagedTunnelRecoveryCooldown(input: {
  readonly current: Duration.Duration;
  readonly sinceLastRecovery: Duration.Duration;
}): Duration.Duration {
  const settled = Duration.sum(input.current, MANAGED_TUNNEL_RECOVERY_SETTLED_AFTER);
  if (Duration.isGreaterThanOrEqualTo(input.sinceLastRecovery, settled)) {
    return MANAGED_TUNNEL_RECOVERY_COOLDOWN;
  }
  return Duration.min(Duration.times(input.current, 2), MANAGED_TUNNEL_RECOVERY_MAX_COOLDOWN);
}

// Existing hosts register on their first boot after an upgrade, and desktop
// auto-update delivers that boot to many hosts at once. Spread the first
// registration so the relay and Cloudflare see a ramp instead of a spike.
const MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER = Duration.seconds(30);
export const firstRegistrationJitter = Random.nextIntBetween(
  0,
  Duration.toMillis(MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER),
).pipe(Effect.map((millis) => Duration.millis(millis)));

const DIRECT_ROUTES_CHECK_INTERVAL = Duration.minutes(1);
// The full lookup asks the Tailscale CLI and probes its HTTPS address, which rarely changes.
const DIRECT_ROUTES_FULL_LOOKUP_EVERY = 10;

/** Keeps T3 Connect told of this machine's addresses for as long as devices may connect. */
export const publishDirectRoutes = Effect.fn("DirectRoutes.publish")(function* (options: {
  readonly accessWanted: Stream.Stream<boolean>;
  readonly startAfter: Duration.Duration;
  readonly resolve: Effect.Effect<ReadonlyArray<RelayEnvironmentRoute>>;
  readonly resolveAvailable: Effect.Effect<ReadonlyArray<RelayEnvironmentRoute>>;
  readonly publish: (routes: ReadonlyArray<RelayEnvironmentRoute>) => Effect.Effect<void>;
}) {
  yield* Effect.sleep(options.startAfter);
  yield* options.accessWanted.pipe(
    Stream.switchMap((wanted) =>
      wanted ? Stream.tick(DIRECT_ROUTES_CHECK_INTERVAL).pipe(Stream.zipWithIndex) : Stream.empty,
    ),
    Stream.runForEach(([, index]) =>
      (index % DIRECT_ROUTES_FULL_LOOKUP_EVERY === 0
        ? options.resolve
        : options.resolveAvailable
      ).pipe(Effect.flatMap(options.publish)),
    ),
  );
});

/**
 * Runs one recovery per request, one at a time: waits out the current
 * cooldown, then calls the relay, retrying it while it stays unavailable.
 * A request that returns `false` without contacting the relay leaves the cooldown unchanged.
 */
export const makeManagedTunnelRecovery = Effect.fn("ManagedTunnelRecovery.make")(function* <
  E,
  R,
>(options: {
  readonly recover: (
    config: RelayManagedEndpointRuntimeConfig,
    context: { readonly onRelayRequest: Effect.Effect<void>; readonly dnsMissing: boolean },
  ) => Effect.Effect<boolean, E, R>;
  readonly isRetryable: (error: E) => boolean;
}) {
  const lock = yield* Semaphore.make(1);
  let lastRecoveryAtMillis = Number.NEGATIVE_INFINITY;
  let cooldown = MANAGED_TUNNEL_RECOVERY_COOLDOWN;
  // A rejection skips the backoff local failures built up. If the tunnel is still rejected
  // after that, replacing it did not help, so further rejections back off like the rest.
  let rejectionTried = false;
  const waitForCooldown = Effect.fn("ManagedTunnelRecovery.waitForCooldown")(function* (
    request?: CloudManagedEndpointRecoveryRequest,
  ) {
    const elapsed = (yield* Clock.currentTimeMillis) - lastRecoveryAtMillis;
    const nextCooldown =
      request?.tunnelRejected && !rejectionTried
        ? MANAGED_TUNNEL_RECOVERY_COOLDOWN
        : nextManagedTunnelRecoveryCooldown({
            current: cooldown,
            sinceLastRecovery: Duration.millis(elapsed),
          });
    const wait = Duration.toMillis(nextCooldown) - elapsed;
    if (wait <= 0) return nextCooldown;
    const sleep = Effect.sleep(Duration.millis(wait));
    // Give way (`null`) to a queued rejection, which waits out only the base cooldown.
    if (
      request &&
      !rejectionTried &&
      Duration.isGreaterThan(nextCooldown, MANAGED_TUNNEL_RECOVERY_COOLDOWN)
    ) {
      return yield* Effect.raceFirst(
        sleep.pipe(Effect.as(nextCooldown)),
        request.nextRejection.pipe(Effect.as(null)),
      );
    }
    yield* sleep;
    return nextCooldown;
  });
  // Measured from the end: a recovery that retried through a long relay
  // outage must not look settled the moment it finishes.
  const recordRecovery = (nextCooldown: Duration.Duration, tunnelRejected: boolean) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.sync(() => {
          // The base cooldown starts a new streak; a longer one continues the current streak.
          if (Duration.equals(nextCooldown, MANAGED_TUNNEL_RECOVERY_COOLDOWN)) {
            rejectionTried = tunnelRejected;
          }
          cooldown = nextCooldown;
          lastRecoveryAtMillis = now;
        }),
      ),
    );
  return (
    config: RelayManagedEndpointRuntimeConfig,
    request?: CloudManagedEndpointRecoveryRequest,
  ) =>
    lock.withPermits(1)(
      waitForCooldown(request).pipe(
        Effect.flatMap((nextCooldown) =>
          nextCooldown === null
            ? Effect.succeed(false)
            : Effect.suspend(() => {
                let contactedRelay = false;
                const onRelayRequest = Effect.sync(() => {
                  contactedRelay = true;
                });
                let dnsMissing = request?.dnsMissing ?? false;
                return Effect.suspend(() => {
                  const attempt = options.recover(config, { onRelayRequest, dnsMissing });
                  // A DNS repair is a full provision, too costly to repeat on a failing relay.
                  dnsMissing = false;
                  return attempt;
                }).pipe(
                  Effect.retry({
                    while: (error) => !request?.dnsOnly && options.isRetryable(error),
                    schedule: managedTunnelRecoveryRetrySchedule,
                  }),
                  Effect.onExit((exit) =>
                    Exit.isSuccess(exit) && !exit.value && !contactedRelay
                      ? Effect.void
                      : recordRecovery(nextCooldown, request?.tunnelRejected ?? false),
                  ),
                );
              }),
        ),
      ),
    );
});

const MANAGED_TUNNEL_ORIGIN_CHECK_INTERVAL = Duration.minutes(1);

const urlOrigin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/**
 * Only this server runs the connector, so an ingress naming another origin is a dead
 * registration. Checks every minute and re-registers this origin on a mismatch,
 * doubling the wait (up to 30 minutes) while the relay keeps routing elsewhere.
 */
export const watchManagedTunnelOrigin = Effect.fn("ManagedTunnelOrigin.watch")(function* <
  E,
  R,
>(options: {
  readonly localOrigin: string;
  /** The service URL cloudflared routes the public hostname to, or `null` while unknown. */
  readonly readIngressOrigin: Effect.Effect<string | null>;
  readonly register: Effect.Effect<unknown, E, R>;
}) {
  const localOrigin = urlOrigin(options.localOrigin);
  let wait = MANAGED_TUNNEL_ORIGIN_CHECK_INTERVAL;
  while (true) {
    yield* Effect.sleep(wait);
    const ingress = yield* options.readIngressOrigin;
    // An unreadable ingress says nothing, so it keeps whatever backoff is running.
    if (ingress === null) continue;
    const ingressOrigin = urlOrigin(ingress);
    if (ingressOrigin !== null && ingressOrigin === localOrigin) {
      wait = MANAGED_TUNNEL_ORIGIN_CHECK_INTERVAL;
      continue;
    }
    yield* Effect.logWarning(
      "T3 Connect routes this server's tunnel to another origin; registering this server again",
      { ingressOrigin: ingressOrigin ?? "unparseable", localOrigin },
    );
    yield* options.register.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to register this server's T3 Connect origin again", {
              cause,
            }),
      ),
    );
    wait = Duration.min(Duration.times(wait, 2), MANAGED_TUNNEL_RECOVERY_MAX_COOLDOWN);
  }
});
