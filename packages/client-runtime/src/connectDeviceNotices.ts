import type { AuthConnectDevice } from "@t3tools/contracts/auth";

/**
 * T3 Connect device keys first seen on a host after `seenThrough`, a host-clock watermark each
 * client keeps for itself so a session the relay minted cannot mark its own arrival as read.
 * A client that has never looked starts from the newest key, so it does not announce itself.
 */
export function unseenConnectDevices(
  devices: ReadonlyArray<AuthConnectDevice>,
  seenThrough: number | undefined,
): { readonly unseen: ReadonlyArray<AuthConnectDevice>; readonly newest: number } {
  const newest = Math.max(0, ...devices.map((device) => device.approvedAt.epochMilliseconds));
  if (seenThrough === undefined) return { unseen: [], newest };
  return {
    unseen: devices.filter((device) => device.approvedAt.epochMilliseconds > seenThrough),
    newest: Math.max(seenThrough, newest),
  };
}

/**
 * One notice for every host with unseen keys. A client signs in to each host with the same key,
 * so a key counts once however many hosts it reached. The address is dropped when hosts disagree.
 */
export function mergeUnseenConnectDevices<
  Host extends { readonly unseen: ReadonlyArray<AuthConnectDevice> },
>(
  hosts: ReadonlyArray<Host>,
): {
  readonly hosts: ReadonlyArray<Host>;
  readonly devices: ReadonlyArray<Pick<AuthConnectDevice, "proofKeyThumbprint" | "client">>;
} {
  const reached = hosts.filter((host) => host.unseen.length > 0);
  const devices = new Map<string, Pick<AuthConnectDevice, "proofKeyThumbprint" | "client">>();
  for (const { proofKeyThumbprint, client } of reached.flatMap((host) => host.unseen)) {
    const known = devices.get(proofKeyThumbprint);
    if (known === undefined) {
      devices.set(proofKeyThumbprint, { proofKeyThumbprint, ...(client ? { client } : {}) });
    } else if (known.client && known.client.ipAddress !== client?.ipAddress) {
      const { ipAddress: _, ...rest } = known.client;
      devices.set(proofKeyThumbprint, { proofKeyThumbprint, client: rest });
    }
  }
  return { hosts: reached, devices: [...devices.values()] };
}

/**
 * Per-host watermarks as each client stores them: `seenThrough` under the environment id, and
 * under `since:<environment id>` the watermark the client started that host at. Keys that were
 * already there at the start were never shown to anyone, so they vouch for nothing.
 */
export type ConnectDevicesSeen = Readonly<Record<string, number>>;

const sinceKey = (environmentId: string) => `since:${environmentId}`;

export function markConnectDevicesSeen(
  seen: ConnectDevicesSeen,
  hosts: ReadonlyArray<{ readonly environmentId: string; readonly newest: number }>,
): ConnectDevicesSeen {
  const next: Record<string, number> = { ...seen };
  for (const { environmentId, newest } of hosts) {
    const seenThrough = next[environmentId];
    next[environmentId] = Math.max(seenThrough ?? 0, newest);
    next[sinceKey(environmentId)] ??= seenThrough ?? newest;
  }
  return next;
}

export interface WatchedConnectHost {
  readonly environmentId: string;
  /** False where devices are approved by hand: those are known, so the watermark only moves. */
  readonly announce: boolean;
  readonly devices: ReadonlyArray<AuthConnectDevice>;
}

/**
 * The notice the watched hosts call for, and the `quiet` hosts whose watermark moves without one.
 * Not announced: `ownKey`, and a key still listed on a host where it arrived while this client
 * watched and the watermark passed it. A revoked key is listed nowhere, so it is announced again.
 */
export function connectDeviceNotice<Host extends WatchedConnectHost>(
  hosts: ReadonlyArray<Host>,
  seen: ConnectDevicesSeen,
  ownKey: string | null,
) {
  const looked = hosts.map((host) => {
    const { unseen, newest } = unseenConnectDevices(host.devices, seen[host.environmentId]);
    return { ...host, unseen: host.announce ? unseen : [], newest };
  });
  const familiar = new Set<string>(ownKey === null ? [] : [ownKey]);
  // Other hosts' lists are only read when there is something to announce.
  if (looked.some((host) => host.unseen.length > 0)) {
    for (const host of looked) {
      const seenThrough = seen[host.environmentId];
      if (seenThrough === undefined) continue;
      const since = seen[sinceKey(host.environmentId)] ?? seenThrough;
      const through = host.announce ? seenThrough : host.newest;
      for (const { proofKeyThumbprint, approvedAt } of host.devices) {
        const at = approvedAt.epochMilliseconds;
        if (at > since && at <= through) familiar.add(proofKeyThumbprint);
      }
    }
  }
  const remaining = looked.map((host) =>
    host.unseen.length === 0
      ? host
      : {
          ...host,
          unseen: host.unseen.filter((device) => !familiar.has(device.proofKeyThumbprint)),
        },
  );
  return {
    ...mergeUnseenConnectDevices(remaining),
    quiet: remaining.filter(
      (host) => host.unseen.length === 0 && seen[host.environmentId] !== host.newest,
    ),
  };
}
