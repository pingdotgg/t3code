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
 * Keys this client already knows about: its own key plus any key already seen on a watched host.
 * Passing this set to `mergeUnseenConnectDevices` stops adding a new host from re-announcing every
 * existing device that connects to it.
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
    for (const device of devices) {
      if (seenThrough === undefined || device.approvedAt.epochMilliseconds <= seenThrough) {
        known.add(device.proofKeyThumbprint);
      }
    }
  }
  return known;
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
