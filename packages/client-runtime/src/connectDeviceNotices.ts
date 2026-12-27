import type { AuthConnectDevice } from "@t3tools/contracts/auth";

/**
 * T3 Connect device keys first seen on a host after `seenThrough`, a host-clock watermark each
 * client keeps for itself so a session the relay minted cannot mark its own arrival as read.
 * A client that has never looked starts from the newest key, so it does not announce itself.
 */
export function unseenConnectDevices(
  devices: ReadonlyArray<AuthConnectDevice>,
  seenThrough: number | undefined,
  ownProofKeyThumbprint?: string | null,
): { readonly unseen: ReadonlyArray<AuthConnectDevice>; readonly newest: number } {
  const newest = Math.max(0, ...devices.map((device) => device.approvedAt.epochMilliseconds));
  if (seenThrough === undefined) return { unseen: [], newest };
  return {
    unseen: devices.filter(
      (device) =>
        device.approvedAt.epochMilliseconds > seenThrough &&
        (ownProofKeyThumbprint == null || device.proofKeyThumbprint !== ownProofKeyThumbprint),
    ),
    newest: Math.max(seenThrough, newest),
  };
}

/**
 * Keys this client already knows about: its own key plus any key already acknowledged on a watched
 * host. Uninitialized hosts (`seenThrough === undefined`) are skipped so their first baseline
 * snapshot cannot hide an unacknowledged device on another host.
 */
export function knownConnectDeviceKeys(
  hosts: ReadonlyArray<{
    readonly devices: ReadonlyArray<AuthConnectDevice>;
    readonly seenThrough: number | undefined;
  }>,
  ownProofKeyThumbprint?: string | null,
): ReadonlySet<string> {
  const known = new Set<string>();
  if (ownProofKeyThumbprint) known.add(ownProofKeyThumbprint);
  for (const { devices, seenThrough } of hosts) {
    if (seenThrough === undefined) continue;
    for (const device of devices) {
      if (device.approvedAt.epochMilliseconds <= seenThrough) {
        known.add(device.proofKeyThumbprint);
      }
    }
  }
  return known;
}

/**
 * Splits non-announced hosts whose watermark changed into hosts safe to persist immediately
 * (`quiet`) and uninitialized hosts (`deferred`) whose first snapshot includes a device currently
 * pending announcement on another host.
 */
export function partitionQuietConnectHosts<
  Host extends {
    readonly devices: ReadonlyArray<AuthConnectDevice>;
    readonly seenThrough: number | undefined;
    readonly newest: number;
  },
>(
  watched: ReadonlyArray<Host>,
  notice: {
    readonly hosts: ReadonlyArray<Host>;
    readonly devices: ReadonlyArray<Pick<AuthConnectDevice, "proofKeyThumbprint">>;
  },
): {
  readonly quiet: ReadonlyArray<Host>;
  readonly deferred: ReadonlyArray<Host>;
} {
  const announcedKeys = new Set(notice.devices.map((device) => device.proofKeyThumbprint));
  const quiet: Array<Host> = [];
  const deferred: Array<Host> = [];
  for (const host of watched) {
    if (notice.hosts.includes(host) || host.seenThrough === host.newest) continue;
    if (
      host.seenThrough === undefined &&
      host.devices.some((device) => announcedKeys.has(device.proofKeyThumbprint))
    ) {
      deferred.push(host);
    } else {
      quiet.push(host);
    }
  }
  return { quiet, deferred };
}

/**
 * One notice for every host with unseen keys. A client signs in to each host with the same key,
 * so a key counts once however many hosts it reached. The address is dropped when hosts disagree.
 */
export function mergeUnseenConnectDevices<
  Host extends { readonly unseen: ReadonlyArray<AuthConnectDevice> },
>(
  hosts: ReadonlyArray<Host>,
  options?: {
    readonly knownProofKeyThumbprints?: ReadonlySet<string>;
  },
): {
  readonly hosts: ReadonlyArray<Host>;
  readonly devices: ReadonlyArray<Pick<AuthConnectDevice, "proofKeyThumbprint" | "client">>;
} {
  const knownKeys = options?.knownProofKeyThumbprints;
  const reached: Array<Host> = [];
  const devices = new Map<string, Pick<AuthConnectDevice, "proofKeyThumbprint" | "client">>();
  for (const host of hosts) {
    let hasUnseen = false;
    for (const { proofKeyThumbprint, client } of host.unseen) {
      if (knownKeys?.has(proofKeyThumbprint)) continue;
      hasUnseen = true;
      const known = devices.get(proofKeyThumbprint);
      if (known === undefined) {
        devices.set(proofKeyThumbprint, { proofKeyThumbprint, ...(client ? { client } : {}) });
      } else if (known.client && known.client.ipAddress !== client?.ipAddress) {
        const { ipAddress: _, ...rest } = known.client;
        devices.set(proofKeyThumbprint, { proofKeyThumbprint, client: rest });
      }
    }
    if (hasUnseen) reached.push(host);
  }
  return { hosts: reached, devices: [...devices.values()] };
}
