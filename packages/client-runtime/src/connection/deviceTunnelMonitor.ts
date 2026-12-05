import type { EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  connectedOverTailscale,
  DEVICE_TUNNEL_PROBE_ATTEMPTS,
  DEVICE_TUNNEL_PROBE_GAP_MS,
  DEVICE_TUNNEL_PROBE_TIMEOUT_MS,
  DEVICE_TUNNEL_SEEN_WINDOW_MS,
  type DeviceTunnelEnvironment,
  type DeviceTunnelObservation,
  type DeviceTunnelProbeResult,
  deviceTunnelSuspects,
  hasTunnelRoute,
  stalledDeviceTunnelEnvironments,
} from "./deviceTunnel.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";

/** Asks Tailscale's own address once. Only mobile provides it; without it the monitor never runs. */
export class DeviceTunnelProbe extends Context.Service<
  DeviceTunnelProbe,
  { readonly request: Effect.Effect<DeviceTunnelProbeResult> }
>()("@t3tools/client-runtime/connection/deviceTunnelMonitor/DeviceTunnelProbe") {}

/** The environments whose failure is Tailscale on this device not passing traffic. */
export class DeviceTunnel extends Context.Service<
  DeviceTunnel,
  { readonly stalled: SubscriptionRef.SubscriptionRef<ReadonlySet<EnvironmentId>> }
>()("@t3tools/client-runtime/connection/deviceTunnelMonitor/DeviceTunnel") {}

const NONE: ReadonlySet<EnvironmentId> = new Set();

const supervisorSnapshot = Stream.unwrap(
  EnvironmentSupervisor.EnvironmentSupervisor.pipe(
    Effect.map((supervisor) =>
      Stream.zipLatestAll(
        SubscriptionRef.changes(supervisor.state),
        SubscriptionRef.changes(supervisor.prepared),
      ),
    ),
  ),
);

function observations(
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
): Stream.Stream<DeviceTunnelObservation> {
  const network = SubscriptionRef.changes(registry.networkStatus);
  return SubscriptionRef.changes(registry.entries).pipe(
    Stream.map((entries) =>
      [...entries].filter(([, entry]) => entry.enabled && hasTunnelRoute(entry)),
    ),
    Stream.switchMap((tunnelEntries) =>
      tunnelEntries.length === 0
        ? network.pipe(Stream.map((status) => ({ network: status, environments: [] })))
        : Stream.zipLatestAll(
            network,
            ...tunnelEntries.map(([environmentId, entry]) =>
              registry.followStream(environmentId, supervisorSnapshot).pipe(
                Stream.map(([state, prepared]): DeviceTunnelEnvironment => ({
                  environmentId,
                  entry,
                  state,
                  connectedTarget: Option.isSome(prepared) ? prepared.value.target : null,
                })),
              ),
            ),
          ).pipe(
            Stream.map(([status, ...environments]) => ({
              network: status,
              environments: environments as ReadonlyArray<DeviceTunnelEnvironment>,
            })),
          ),
    ),
  );
}

const watch = Effect.fn("DeviceTunnel.watch")(function* (
  probe: DeviceTunnelProbe["Service"],
  stalled: SubscriptionRef.SubscriptionRef<ReadonlySet<EnvironmentId>>,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  let tunnelSeenAt: number | null = null;
  let wasConnectedOverTailscale = false;
  let wasEligible = false;
  let latest: DeviceTunnelObservation | null = null;
  let roundProbes: ReadonlyArray<DeviceTunnelProbeResult> | null = null;
  let published: ReadonlySet<EnvironmentId> = NONE;

  const setStalled = (ids: ReadonlyArray<EnvironmentId>) =>
    Effect.suspend(() => {
      if (published.size === ids.length && ids.every((id) => published.has(id))) {
        return Effect.void;
      }
      published = ids.length === 0 ? NONE : new Set(ids);
      return SubscriptionRef.set(stalled, published);
    });

  const request = probe.request.pipe(
    Effect.timeoutOption(Duration.millis(DEVICE_TUNNEL_PROBE_TIMEOUT_MS)),
    Effect.map(Option.getOrElse((): DeviceTunnelProbeResult => "silent")),
  );

  const publish = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const ids =
      latest === null || roundProbes === null
        ? []
        : stalledDeviceTunnelEnvironments({
            observation: latest,
            tunnelSeenAt,
            now,
            probes: roundProbes,
          });
    yield* setStalled(ids);
    return ids.length > 0;
  });

  // One cancellable probe round per continuous eligible period; suspect ID churn updates
  // `latest` without restarting the round or exceeding the probe cap.
  const runEligiblePeriod = Effect.gen(function* () {
    roundProbes = null;
    const probes: Array<DeviceTunnelProbeResult> = [];
    for (let attempt = 0; attempt < DEVICE_TUNNEL_PROBE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) yield* Effect.sleep(Duration.millis(DEVICE_TUNNEL_PROBE_GAP_MS));
      const beforeProbe = yield* Clock.currentTimeMillis;
      if (
        latest === null ||
        deviceTunnelSuspects({ observation: latest, tunnelSeenAt, now: beforeProbe }).length === 0
      ) {
        yield* setStalled([]);
        return;
      }
      const result = yield* request;
      if (result === "answered") {
        tunnelSeenAt = Math.max(tunnelSeenAt ?? 0, yield* Clock.currentTimeMillis);
        roundProbes = [...probes, result];
        yield* setStalled([]);
        return;
      }
      probes.push(result);
    }
    roundProbes = probes;
    const isStalled = yield* publish;
    if (!isStalled || tunnelSeenAt === null) return;
    // Clear the claim once the liveness window expires, even if no further observation arrives.
    const now = yield* Clock.currentTimeMillis;
    const remaining = tunnelSeenAt + DEVICE_TUNNEL_SEEN_WINDOW_MS + 1 - now;
    if (remaining > 0) yield* Effect.sleep(Duration.millis(remaining));
    roundProbes = null;
    yield* setStalled([]);
  });

  yield* observations(registry).pipe(
    Stream.mapEffect((observation) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => {
          latest = observation;
          const tailscaleLive = connectedOverTailscale(observation);
          // Stamp both while connected and on the drop transition so a long healthy session does
          // not age out before it fails.
          if (tailscaleLive || wasConnectedOverTailscale) tunnelSeenAt = now;
          wasConnectedOverTailscale = tailscaleLive;
          const eligible = deviceTunnelSuspects({ observation, tunnelSeenAt, now }).length > 0;
          const continuing = wasEligible;
          wasEligible = eligible;
          if (!eligible) {
            roundProbes = null;
            return Effect.as(setStalled([]), false);
          }
          // A new eligible period waits for its own round; a round that finished as the last
          // period ended must not speak for this one.
          return continuing && roundProbes !== null
            ? Effect.as(publish, true)
            : Effect.succeed(true);
        }),
      ),
    ),
    Stream.changes,
    Stream.switchMap((eligible) =>
      eligible ? Stream.fromEffect(runEligiblePeriod) : Stream.empty,
    ),
    Stream.runDrain,
  );
});

export const make = Effect.gen(function* () {
  const stalled = yield* SubscriptionRef.make(NONE);
  const probe = yield* Effect.serviceOption(DeviceTunnelProbe);
  if (Option.isSome(probe)) {
    yield* watch(probe.value, stalled).pipe(Effect.forkScoped);
  }
  return DeviceTunnel.of({ stalled });
});

export const layer = Layer.effect(DeviceTunnel, make);

export const layerProbe = (service: DeviceTunnelProbe["Service"]) =>
  Layer.succeed(DeviceTunnelProbe, DeviceTunnelProbe.of(service));
