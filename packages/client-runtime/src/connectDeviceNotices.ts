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

export function markConnectDevicesSeen(
  seen: Readonly<Record<string, number>>,
  hosts: ReadonlyArray<{ readonly environmentId: string; readonly newest: number }>,
): Readonly<Record<string, number>> {
  const next = { ...seen };
  for (const { environmentId, newest } of hosts) {
    next[environmentId] = Math.max(next[environmentId] ?? 0, newest);
  }
  return next;
}

/**
 * Keys whose notice the user answered, as each client stores them: the key's approval time on
 * that host under `<environment id>:<thumbprint>`. An entry outlives its host being offline.
 */
export type ConnectDevicesAnswered = Readonly<Record<string, number>>;

type ListedHost = Pick<WatchedConnectHost, "environmentId" | "devices">;

const lists = (host: ListedHost | undefined, thumbprint: string, approvedAt: number) =>
  host?.devices.some(
    (device) =>
      device.proofKeyThumbprint === thumbprint &&
      device.approvedAt.epochMilliseconds === approvedAt,
  ) === true;

/**
 * Forgets a key on every host once a loaded host no longer lists it with the approval time it was
 * answered at: after a revocation the key's return is announced, whatever other hosts still list.
 * Returns the same record when nothing changed.
 */
export function pruneConnectDevicesAnswered(
  answered: ConnectDevicesAnswered,
  hosts: ReadonlyArray<ListedHost>,
): ConnectDevicesAnswered {
  const thumbprintOf = (entry: string) => entry.slice(entry.lastIndexOf(":") + 1);
  const revoked = new Set<string>();
  for (const entry in answered) {
    const thumbprint = thumbprintOf(entry);
    const environmentId = entry.slice(0, -thumbprint.length - 1);
    const host = hosts.find((listed) => listed.environmentId === environmentId);
    if (host !== undefined && !lists(host, thumbprint, answered[entry]!)) revoked.add(thumbprint);
  }
  if (revoked.size === 0) return answered;
  return Object.fromEntries(
    Object.entries(answered).filter(([entry]) => !revoked.has(thumbprintOf(entry))),
  );
}

/** Remembers an answered notice's keys, those its host still lists: an alert can outlive them. */
export function answerConnectDevices(
  answered: ConnectDevicesAnswered,
  notice: ReadonlyArray<{
    readonly environmentId: string;
    readonly unseen: ReadonlyArray<AuthConnectDevice>;
  }>,
  hosts: ReadonlyArray<ListedHost>,
): ConnectDevicesAnswered {
  const next = { ...answered };
  for (const { environmentId, unseen } of notice) {
    const host = hosts.find((listed) => listed.environmentId === environmentId);
    for (const { proofKeyThumbprint, approvedAt } of unseen) {
      if (!lists(host, proofKeyThumbprint, approvedAt.epochMilliseconds)) continue;
      next[`${environmentId}:${proofKeyThumbprint}`] = approvedAt.epochMilliseconds;
    }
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
 * Not announced: `ownKey`, and a key answered for on any host. `answered` is only read when a
 * key arrived, and a loaded host that no longer lists a key does not vouch for it.
 */
export function connectDeviceNotice<Host extends WatchedConnectHost>(
  hosts: ReadonlyArray<Host>,
  seen: Readonly<Record<string, number>>,
  ownKey: string | null,
  answered: () => ConnectDevicesAnswered,
) {
  const looked = hosts.map((host) => {
    const { unseen, newest } = unseenConnectDevices(host.devices, seen[host.environmentId]);
    return { ...host, unseen: host.announce ? unseen : [], newest };
  });
  const familiar = new Set<string>(ownKey === null ? [] : [ownKey]);
  if (looked.some((host) => host.unseen.length > 0)) {
    for (const entry in pruneConnectDevicesAnswered(answered(), hosts)) {
      familiar.add(entry.slice(entry.lastIndexOf(":") + 1));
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
