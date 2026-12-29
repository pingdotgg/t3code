import type { AuthConnectDevice } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

const MAX_REMOVED_PER_HOST = 200;

/** Bounded backoff delays (ms) for retrying a failed own-device key lookup. */
export const OWN_DEVICE_KEY_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const;

/** What this client remembers about T3 Connect devices it has already told its user about. */
export interface ConnectDevicesSeen {
  /**
   * Host-clock watermark per host. Each client keeps its own, so a session the relay minted
   * cannot mark its own arrival as read.
   */
  readonly seenThrough: Readonly<Record<string, number>>;
  /**
   * The device keys each host has listed. `true` means the user answered a notice about the key
   * there and it was not revoked there since, so it is no news on other hosts.
   */
  readonly known: Readonly<Record<string, Readonly<Record<string, boolean>>>>;
}

interface WatchedHost {
  readonly environmentId: EnvironmentId;
  readonly approvalRequired: boolean;
  readonly devices: ReadonlyArray<AuthConnectDevice>;
}

interface Arrivals {
  readonly environmentId: EnvironmentId;
  readonly unseen: ReadonlyArray<AuthConnectDevice>;
  readonly newest: number;
}

interface HostArrivals extends Arrivals {
  /** The host's `known` entry as its list has it now, before the user hears of `unseen`. */
  readonly known: Readonly<Record<string, boolean>>;
  readonly knownChanged: boolean;
}

interface AnnouncedArrivals extends Arrivals {
  /** The `unseen` devices the notice is about; the others were known from another host. */
  readonly news: ReadonlyArray<AuthConnectDevice>;
}

type NoticeDevice = Pick<AuthConnectDevice, "proofKeyThumbprint" | "client">;

/** Device keys that reached one host since its watermark. A first load starts at the newest key. */
export function connectDeviceArrivals<Host extends WatchedHost>(
  host: Host,
  seen: ConnectDevicesSeen,
): Host & HostArrivals {
  const seenThrough = seen.seenThrough[host.environmentId];
  const before = seen.known[host.environmentId] ?? {};
  const unseen: Array<AuthConnectDevice> = [];
  const listed: Record<string, boolean> = {};
  let newest = seenThrough ?? 0;
  let knownChanged = false;
  for (const device of host.devices) {
    const key = device.proofKeyThumbprint;
    const approvedAt = device.approvedAt.epochMilliseconds;
    newest = Math.max(newest, approvedAt);
    if (seenThrough !== undefined && approvedAt > seenThrough) {
      unseen.push(device);
      // Listed before and new again: it was revoked here and came back.
      if (before[key] === undefined) continue;
      listed[key] = false;
    } else {
      listed[key] = before[key] ?? false;
    }
    knownChanged ||= listed[key] !== before[key];
  }
  const removed = Object.keys(before).filter((key) => listed[key] === undefined);
  knownChanged ||= removed.some((key) => before[key]);
  return {
    ...host,
    unseen,
    newest,
    known: {
      ...Object.fromEntries(removed.slice(-MAX_REMOVED_PER_HOST).map((key) => [key, false])),
      ...listed,
    },
    knownChanged,
  };
}

/**
 * One notice for every host with new device keys. A client signs in to each host with the same
 * key, so a key counts once however many hosts it reached. `quiet` is what to save without asking.
 */
export function mergeConnectDeviceArrivals<Host extends WatchedHost & HostArrivals>(
  hosts: ReadonlyArray<Host>,
  seen: ConnectDevicesSeen,
  ownProofKeyThumbprint: string | null,
): {
  readonly hosts: ReadonlyArray<Host & AnnouncedArrivals>;
  readonly devices: ReadonlyArray<NoticeDevice>;
  readonly quiet: ReadonlyArray<HostArrivals>;
} {
  // A host that is not connected still vouches for the keys it listed last. One that requires
  // approval vouches for nothing by that: it keeps devices that got in before it did.
  const isKnown = (key: string) =>
    hosts.some((host) => host.known[key] === true) ||
    Object.entries(seen.known).some(
      ([environmentId, known]) =>
        known[key] === true && !hosts.some((host) => host.environmentId === environmentId),
    );

  const announced: Array<Host & AnnouncedArrivals> = [];
  const quiet: Array<HostArrivals> = [];
  const devices = new Map<string, NoticeDevice>();
  for (const host of hosts) {
    const news = host.approvalRequired
      ? []
      : host.unseen.filter(
          ({ proofKeyThumbprint: key }) =>
            key !== ownProofKeyThumbprint && (host.known[key] !== undefined || !isKnown(key)),
        );
    const seenThrough = seen.seenThrough[host.environmentId];
    if (news.length > 0) {
      announced.push({ ...host, news });
      if (host.knownChanged) quiet.push({ ...host, unseen: [], newest: seenThrough ?? 0 });
    } else if (host.knownChanged || host.newest !== seenThrough) {
      quiet.push(host);
    }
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

const withKeys = (devices: ReadonlyArray<AuthConnectDevice>, acknowledged: boolean) =>
  Object.fromEntries(devices.map((device) => [device.proofKeyThumbprint, acknowledged]));

/** The user has answered the notice for these hosts. */
export function acknowledgeConnectDevices(
  seen: ConnectDevicesSeen,
  hosts: ReadonlyArray<AnnouncedArrivals>,
  currentHosts?: ReadonlyMap<EnvironmentId, Pick<WatchedHost, "devices">>,
): ConnectDevicesSeen {
  const seenThrough = { ...seen.seenThrough };
  const known = { ...seen.known };
  for (const { environmentId, newest, unseen, news } of hosts) {
    seenThrough[environmentId] = Math.max(seenThrough[environmentId] ?? 0, newest);
    const currentDevices = currentHosts?.get(environmentId)?.devices;
    const stillPresentNews =
      currentHosts === undefined
        ? news
        : news.filter((device) =>
            (currentDevices ?? []).some(
              (current) =>
                current.proofKeyThumbprint === device.proofKeyThumbprint &&
                current.approvedAt.epochMilliseconds === device.approvedAt.epochMilliseconds,
            ),
          );
    known[environmentId] = {
      ...known[environmentId],
      ...withKeys(unseen, false),
      ...withKeys(stillPresentNews, true),
    };
  }
  return { seenThrough, known };
}

/** Saves a notice's `quiet` hosts. Nobody was asked, so their arrivals vouch for nothing. */
export function settleConnectDevices(
  seen: ConnectDevicesSeen,
  quiet: ReadonlyArray<HostArrivals>,
): ConnectDevicesSeen {
  const seenThrough = { ...seen.seenThrough };
  const known = { ...seen.known };
  for (const { environmentId, newest, unseen, known: listed } of quiet) {
    seenThrough[environmentId] = Math.max(seenThrough[environmentId] ?? 0, newest);
    known[environmentId] = { ...listed, ...withKeys(unseen, false) };
  }
  return { seenThrough, known };
}

/**
 * Marks devices matching a manually approved verification code as acknowledged on `environmentId`,
 * without treating automatic baselines or pre-existing approval-required devices as acknowledged.
 */
export function acknowledgeApprovedConnectDevices(
  seen: ConnectDevicesSeen,
  environmentId: EnvironmentId,
  devices: ReadonlyArray<AuthConnectDevice>,
  approvedCodes: ReadonlySet<string>,
): { readonly seen: ConnectDevicesSeen; readonly matchedCodes: ReadonlyArray<string> } {
  if (approvedCodes.size === 0) return { seen, matchedCodes: [] };
  const matched = devices.filter((device) => approvedCodes.has(device.verificationCode));
  if (matched.length === 0) return { seen, matchedCodes: [] };
  const currentSeenThrough = seen.seenThrough[environmentId];
  const nextSeenThrough = matched.reduce(
    (latest, device) => Math.max(latest, device.approvedAt.epochMilliseconds),
    currentSeenThrough ?? 0,
  );
  const currentKnown = seen.known[environmentId] ?? {};
  const matchedCodes = [...new Set(matched.map((device) => device.verificationCode))];
  const changed =
    nextSeenThrough !== currentSeenThrough ||
    matched.some((device) => currentKnown[device.proofKeyThumbprint] !== true);
  if (!changed) return { seen, matchedCodes };
  return {
    seen: {
      seenThrough: { ...seen.seenThrough, [environmentId]: nextSeenThrough },
      known: {
        ...seen.known,
        [environmentId]: {
          ...currentKnown,
          ...withKeys(matched, true),
        },
      },
    },
    matchedCodes,
  };
}
