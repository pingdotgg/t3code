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
import * as Order from "effect/Order";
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
    readonly resolveTargets: () => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
    /** Waits for an expired value's refresh instead of answering stale. */
    readonly resolveSettledTargets: () => Effect.Effect<ReadonlyArray<RemoteOpenTarget>>;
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

  // Stops at the first batch with a listener, so it reports only the listeners in that batch.
  const firstSshdListeners = Effect.fn("RemoteOpenTargets.firstSshdListeners")(function* (
    addresses: Iterable<string>,
  ) {
    for (const batch of Arr.chunksOf(Arr.fromIterable(addresses), SSH_PROBE_BATCH)) {
      const listening = yield* Effect.filter(
        batch,
        (address) => net.hasListenerOnHost(SSH_PORT, address),
        { concurrency: "unbounded" },
      );
      if (listening.length > 0) return listening;
    }
    return [];
  });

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
        (yield* firstSshdListeners(tailnetAddresses)).length > 0 ||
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
    // IPv4 first: only IPv4 listeners become `lan` targets, and probing stops at the first hit.
    const lanListeners = yield* firstSshdListeners(
      Arr.sortWith(lanAddresses, (address) => (NodeNet.isIPv4(address) ? 0 : 1), Order.Number),
    );
    if (lanListeners.length === 0) return targets;

    const user = username === null ? {} : { username };
    const mdnsHostLabel = yield* readMdnsHostLabel;
    if (mdnsHostLabel.length > 0) {
      targets.push({ kind: "mdns", host: `${mdnsHostLabel}.local`, ...user });
    }
    // Clients pick one only when it is the address they reach this server on.
    for (const address of lanListeners) {
      if (NodeNet.isIPv4(address) && isPrivateNetworkHost(address)) {
        targets.push({ kind: "lan", host: address, ...user });
      }
    }

    return targets;
  });

  // Advertised on every client connect; probing sshd and tailscaled is slow
  // on a loaded host, so serve the last result while it refreshes.
  const cachedTargets = yield* makeStaleWhileRevalidate(discoverTargets, TARGETS_CACHE_TTL);

  return RemoteOpenTargets.of({
    resolveTargets: Effect.fn("RemoteOpenTargets.resolveTargets")(function () {
      return cachedTargets.read;
    }),
    resolveSettledTargets: Effect.fn("RemoteOpenTargets.resolveSettledTargets")(function () {
      return cachedTargets.settled;
    }),
  });
});

export const layer = Layer.effect(RemoteOpenTargets, make);
