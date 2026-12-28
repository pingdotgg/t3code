import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const MAX_ACKNOWLEDGED = 500;

/** What this client remembers about T3 Connect devices it has already told its user about. */
export interface ConnectDevicesSeen {
  /**
   * Host-clock watermark per host. Each client keeps its own, so a session the relay minted
   * cannot mark its own arrival as read.
   */
  readonly seenThrough: Readonly<Record<string, number>>;
  /** `host:key` pairs the user acknowledged or approved by hand, oldest first. */
  readonly acknowledged: ReadonlyArray<string>;
}

interface WatchedHost {
  readonly environmentId: EnvironmentId;
  readonly approvalRequired: boolean;
  readonly devices: ReadonlyArray<AuthConnectDevice>;
}

interface HostArrivals {
  readonly environmentId: EnvironmentId;
  readonly unseen: ReadonlyArray<AuthConnectDevice>;
  readonly newest: number;
}

type NoticeDevice = Pick<AuthConnectDevice, "proofKeyThumbprint" | "client">;

const acknowledgement = (environmentId: EnvironmentId, proofKeyThumbprint: string) =>
  `${environmentId}:${proofKeyThumbprint}`;

/**
 * One notice for every host with new device keys. A client signs in to each host with the same
 * key, so a key counts once however many hosts it reached. `quiet` hosts have a watermark to
 * save and nothing to announce.
 */
export function connectDeviceNotice<Host extends WatchedHost>(
  hosts: ReadonlyArray<Host>,
  seen: ConnectDevicesSeen,
  ownProofKeyThumbprint: string | null,
): {
  readonly hosts: ReadonlyArray<Host & HostArrivals>;
  readonly devices: ReadonlyArray<NoticeDevice>;
  readonly quiet: ReadonlyArray<Host & HostArrivals>;
} {
  const acknowledged = new Set(seen.acknowledged);
  // Known only while a host that vouched for it still lists it: a revoked device that returns is news.
  const known = new Set<string>();
  const arrivals = hosts.map((host) => {
    // A host watched for the first time starts at its newest key, without acknowledging any.
    const seenThrough = seen.seenThrough[host.environmentId] ?? Infinity;
    const unseen: Array<AuthConnectDevice> = [];
    let newest = seen.seenThrough[host.environmentId] ?? 0;
    for (const device of host.devices) {
      const key = device.proofKeyThumbprint;
      const approvedAt = device.approvedAt.epochMilliseconds;
      newest = Math.max(newest, approvedAt);
      const isUnseen = approvedAt > seenThrough && key !== ownProofKeyThumbprint;
      if (isUnseen) unseen.push(device);
      if (
        isUnseen
          ? host.approvalRequired
          : acknowledged.has(acknowledgement(host.environmentId, key))
      ) {
        known.add(key);
      }
    }
    return { ...host, unseen, newest };
  });

  const announced: Array<Host & HostArrivals> = [];
  const quiet: Array<Host & HostArrivals> = [];
  const devices = new Map<string, NoticeDevice>();
  for (const host of arrivals) {
    const news = host.approvalRequired
      ? []
      : host.unseen.filter(
          ({ proofKeyThumbprint: key }) =>
            // Acknowledged here and unseen again means it was revoked here and came back.
            !known.has(key) || acknowledged.has(acknowledgement(host.environmentId, key)),
        );
    if (news.length > 0) announced.push(host);
    else if (seen.seenThrough[host.environmentId] !== host.newest) quiet.push(host);
    for (const { proofKeyThumbprint, client } of news) {
      const previous = devices.get(proofKeyThumbprint);
      if (previous === undefined) {
        devices.set(proofKeyThumbprint, { proofKeyThumbprint, ...(client ? { client } : {}) });
      } else if (previous.client && previous.client.ipAddress !== client?.ipAddress) {
        // The address is dropped when hosts disagree.
        const { ipAddress: _, ...rest } = previous.client;
        devices.set(proofKeyThumbprint, { proofKeyThumbprint, client: rest });
      }
    }
  }
  return { hosts: announced, devices: [...devices.values()], quiet };
}

/** Moves the hosts' watermarks and remembers the devices that arrived on them. */
export function acknowledgeConnectDevices(
  seen: ConnectDevicesSeen,
  hosts: ReadonlyArray<HostArrivals>,
): ConnectDevicesSeen {
  const seenThrough = { ...seen.seenThrough };
  const acknowledged = new Set(seen.acknowledged);
  for (const { environmentId, newest, unseen } of hosts) {
    seenThrough[environmentId] = Math.max(seenThrough[environmentId] ?? 0, newest);
    for (const { proofKeyThumbprint } of unseen) {
      const entry = acknowledgement(environmentId, proofKeyThumbprint);
      acknowledged.delete(entry);
      acknowledged.add(entry);
    }
  }
  return { seenThrough, acknowledged: [...acknowledged].slice(-MAX_ACKNOWLEDGED) };
}
