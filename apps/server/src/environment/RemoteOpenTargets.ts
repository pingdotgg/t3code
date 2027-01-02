import * as NodeNet from "node:net";
import type { RemoteOpenTarget } from "@t3tools/contracts/editor";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { readTailscaleSshEnabled, readTailscaleStatus } from "@t3tools/tailscale";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { makeStaleWhileRevalidate } from "./staleWhileRevalidate.ts";

const SSH_PORT = 22;
// Host addresses carry no zone, so dialing one leaves through an arbitrary interface.
const IPV6_LINK_LOCAL = /^fe[89ab][0-9a-f]:/i;
const TARGETS_CACHE_TTL = "60 seconds";
// sshd's default MaxStartups 10:30:100 drops connections past 10 unauthenticated
// ones; Docker hosts list a gateway address per running bridge network.
const SSH_PROBE_BATCH = 4;

export class RemoteOpenTargets extends Context.Service<
  RemoteOpenTargets,
  {
    /** `connectionAddress` is the server address the asking client is connected to. */
    readonly resolveTargets: (
      connectionAddress?: string,
    ) => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
    /** Waits for an expired value's refresh instead of answering stale. */
    readonly resolveSettledTargets: (
      connectionAddress?: string,
    ) => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
  }
>()("t3/environment/RemoteOpenTargets") {}

/** @public */
export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const processRunner = yield* ProcessRunner.ProcessRunner;

  // macOS publishes its Bonjour name (System Settings → Local Hostname), which can
  // differ from the Unix hostname; elsewhere mDNS uses the hostname's first label.
  const readMdnsHostLabel = Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "darwin") {
      const localHostName = yield* processRunner
        .run({
          command: "scutil",
          args: ["--get", "LocalHostName"],
          timeout: "5 seconds",
          timeoutBehavior: "timedOutResult",
        })
        .pipe(
          Effect.map((result) => (result.code === 0 ? result.stdout.trim() : "")),
          Effect.orElseSucceed(() => ""),
        );
      if (localHostName.length > 0) return localHostName;
    }
    const hostname = yield* HostProcess.Hostname;
    return hostname.split(".")[0]?.trim() ?? "";
  });

  const sshdListensOnAny = (addresses: Iterable<string>) =>
    Effect.findFirst(Arr.chunksOf(Arr.fromIterable(addresses), SSH_PROBE_BATCH), (batch) =>
      Effect.forEach(batch, (address) => net.hasListenerOnHost(SSH_PORT, address), {
        concurrency: "unbounded",
      }).pipe(Effect.map((listening) => listening.includes(true))),
    ).pipe(Effect.map(Option.isSome));

  const discoverTargets = Effect.gen(function* () {
    const username = yield* HostProcess.Username;

    const tailscaleStatus = yield* readTailscaleStatus.pipe(
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const magicDnsName =
      tailscaleStatus?.running === false ? null : (tailscaleStatus?.magicDnsName ?? null);
    const hostAddresses = [...(yield* yield* HostProcess.Addresses)];
    // Status lists only IPv4; take the tailnet IPv6 address from the interfaces.
    const tailnetAddresses = new Set([
      ...(tailscaleStatus?.tailnetIpv4Addresses ?? []),
      ...hostAddresses.filter(isTailnetHost),
    ]);

    const targets: Array<RemoteOpenTarget> = [];

    // Probe the addresses each peer dials: sshd may be bound (ListenAddress) to
    // loopback, the LAN or the tailnet alone, and Tailscale SSH needs no sshd.
    if (magicDnsName !== null) {
      const sshRoute =
        (yield* sshdListensOnAny(tailnetAddresses)) ||
        (yield* readTailscaleSshEnabled.pipe(
          Effect.orElseSucceed(() => false),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ));
      if (sshRoute) {
        targets.push({
          kind: "tailscale",
          host: magicDnsName,
          ...(username === null ? {} : { username }),
        });
      }
    }

    // Dialing a VPN tunnel address can loop inside the VPN client (Zscaler on macOS).
    const tunnelAddresses = yield* yield* HostProcess.TunnelAddresses;
    const lanAddresses = hostAddresses.filter(
      (address) =>
        !isLocalLoopbackHost(address) &&
        !IPV6_LINK_LOCAL.test(address) &&
        !tailnetAddresses.has(address) &&
        !tunnelAddresses.has(address),
    );
    if (!(yield* sshdListensOnAny(lanAddresses))) return targets;

    const mdnsHostLabel = yield* readMdnsHostLabel;
    if (mdnsHostLabel.length > 0) {
      targets.push({
        kind: "mdns",
        host: `${mdnsHostLabel}.local`,
        ...(username === null ? {} : { username }),
      });
    }

    return targets;
  });

  // Advertised on every client connect; probing sshd and tailscaled is slow
  // on a loaded host, so serve the last result while it refreshes.
  const cachedTargets = yield* makeStaleWhileRevalidate(discoverTargets, TARGETS_CACHE_TTL);

  // The scan above stops at the first listener, so the address a client uses gets its own check.
  // Keyed by this host's own addresses, which bounds the map.
  const scope = yield* Effect.scope;
  const sshdByAddress = new Map<
    string,
    Effect.Success<ReturnType<typeof makeStaleWhileRevalidate<boolean>>>
  >();
  const sshdOnAddress = Effect.fn("RemoteOpenTargets.sshdOnAddress")(function* (address: string) {
    const known = sshdByAddress.get(address);
    if (known !== undefined) return known;
    const probe = Effect.gen(function* () {
      const tunnelAddresses = yield* yield* HostProcess.TunnelAddresses;
      return !tunnelAddresses.has(address) && (yield* net.hasListenerOnHost(SSH_PORT, address));
    });
    const cached = yield* makeStaleWhileRevalidate(probe, TARGETS_CACHE_TTL).pipe(
      Scope.provide(scope),
    );
    sshdByAddress.set(address, cached);
    return cached;
  });

  const withConnectionAddress = Effect.fn("RemoteOpenTargets.withConnectionAddress")(function* (
    freshness: "read" | "settled",
    address: string | undefined,
  ) {
    const targets = yield* cachedTargets[freshness];
    if (
      address === undefined ||
      // Zed passes a percent-encoded IPv6 host to `ssh` undecoded.
      !NodeNet.isIPv4(address) ||
      !isPrivateNetworkHost(address) ||
      isLocalLoopbackHost(address) ||
      isTailnetHost(address)
    ) {
      return targets;
    }
    const sshd = yield* sshdOnAddress(address);
    if (!(yield* sshd[freshness])) return targets;
    const username = yield* HostProcess.Username;
    return [
      ...targets,
      { kind: "lan" as const, host: address, ...(username === null ? {} : { username }) },
    ];
  });

  return RemoteOpenTargets.of({
    resolveTargets: Effect.fn("RemoteOpenTargets.resolveTargets")(function (connectionAddress) {
      return withConnectionAddress("read", connectionAddress);
    }),
    resolveSettledTargets: Effect.fn("RemoteOpenTargets.resolveSettledTargets")(
      function (connectionAddress) {
        return withConnectionAddress("settled", connectionAddress);
      },
    ),
  });
});

export const layer = Layer.effect(RemoteOpenTargets, make);
