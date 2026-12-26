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
