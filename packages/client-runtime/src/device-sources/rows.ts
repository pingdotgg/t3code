import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceHostConfig,
  DevicePlatform,
  DevicePlatformAvailability,
  DeviceServiceState,
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
} from "@t3tools/contracts/device";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { type M, msg } from "gt-i18n";

import { easSessionLimits } from "./easHosts.ts";
import { simlockLeaseLimits } from "./simlockHosts.ts";
import { groupDeviceHosts } from "./sshHosts.ts";

/** A connected environment, as the list of device sources needs it. */
export interface DeviceSourceMember {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** What its icon shows, where the client draws one next to the name. */
  readonly machine?: EnvironmentMachineKind;
  readonly settings:
    | Pick<
        ServerSettings,
        "deviceHosts" | "easDeviceHosts" | "simlockDeviceHosts" | "enableDeviceSupport"
      >
    | undefined;
  /** A policy fixes the Simlock pools there. */
  readonly simlockLocked: boolean;
  readonly state: DeviceServiceState | undefined;
}

/** Something on one environment that is in progress or needs a fix; a working source has none. */
export interface DeviceSourceStatus {
  readonly tone: "pending" | "warning" | "error";
  readonly label: string;
  readonly detail?: string | undefined;
  /** Asks the environment again: about one host, or about its own simulators. */
  readonly retry?: { readonly hostId?: string } | undefined;
}

/** A source on one environment whose devices are on. */
export interface DeviceSourceEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly added: boolean;
  readonly status?: DeviceSourceStatus | undefined;
  /** Unknown until the environment's hub has reached the source. */
  readonly platforms?: ReadonlyArray<DevicePlatformAvailability> | undefined;
}

export interface DeviceSourceRow {
  readonly key: string;
  readonly title: string;
  readonly kind: "local" | DeviceHostConfig["kind"];
  readonly description: string;
  readonly environments: ReadonlyArray<DeviceSourceEnvironment>;
  /**
   * One machine or account every environment reaches the same way (an SSH host, Expo, a Simlock
   * pool), so its platforms are the same for all of them. Local simulators differ per machine.
   */
  readonly shared: boolean;
  /** Null for the simulators each environment has itself. */
  readonly host: DeviceHostConfig | null;
  /** The environments that have the host. */
  readonly holders: ReadonlySet<EnvironmentId>;
  /** The ids the host goes by, which can differ between environments. */
  readonly hostIds: ReadonlySet<string>;
  /** Set when a save must stay on these environments, for a host that differs between them. */
  readonly only?: ReadonlySet<EnvironmentId> | undefined;
  /** False where a policy fixes the host on every environment that has it. */
  readonly editable: boolean;
}

export const DEVICE_SOURCE_KIND_LABELS = { ssh: "SSH", eas: "Expo", simlock: "Simlock" } as const;
export const DEVICE_PLATFORM_LABELS = { ios: "iOS", android: "Android" } as const;

/** Platforms whose latest listing on a ready host may be missing devices. */
export const incompleteListings = (
  status: DeviceServiceState["hostStatuses"][string] | undefined,
): DevicePlatform[] =>
  (["ios", "android"] as const).filter(
    (platform) =>
      status?.status === "ready" &&
      (status.incompletePlatforms?.includes(platform) ||
        (platform === "android" && status.androidDiscoveryIncomplete === true)),
  );

/**
 * `hostStatus` only tracks this machine. A machine without simulator tooling never
 * starts its own hub, so setup and the panel must also count remote device hosts.
 */
export function deviceHubReadiness(state: DeviceServiceState) {
  const statuses = Object.values(state.hostStatuses).map((host) => host.status);
  const ready = state.hostStatus === "ready" || statuses.includes("ready");
  const busy =
    !ready &&
    [state.hostStatus, ...statuses].some(
      (status) => status === "installing" || status === "starting",
    );
  return { ready, busy };
}

/** What a configured host is doing on one environment, when it is not simply working. */
function hostStatus(
  state: DeviceServiceState | undefined,
  hostId: string,
  resolve: M,
): DeviceSourceStatus | undefined {
  if (!state) return { tone: "pending", label: resolve(msg("Loading")) };
  const status = state.hostStatuses[hostId];
  switch (status?.status) {
    case "ready": {
      const incomplete = incompleteListings(status);
      if (incomplete.length === 0) return undefined;
      const label =
        incomplete.length > 1
          ? resolve(msg("Device list may be incomplete"))
          : incomplete[0] === "ios"
            ? resolve(msg("iOS list may be incomplete"))
            : resolve(msg("Android list may be incomplete"));
      return { tone: "warning", label, detail: status.detail };
    }
    case "installing":
    case "starting":
      return { tone: "pending", label: resolve(msg("Starting")), detail: status.detail };
    case "failed":
      return {
        tone: "error",
        label: resolve(msg({ context: "device host status" })`Failed`),
        detail: status.detail,
      };
    default:
      return undefined;
  }
}

const hostPlatforms = (state: DeviceServiceState | undefined, hostId: string) =>
  state?.hosts.find((host) => host.id === hostId)?.platforms;

/**
 * Every device source the environments can open, one row each. A source configured on several
 * environments is one row; `environments` says how it stands on each whose devices are on.
 */
export function deviceSourceRows(
  members: ReadonlyArray<DeviceSourceMember>,
  input: {
    /** Hosts whose connection is being tested. */
    readonly testing?: ReadonlySet<string>;
  },
  resolve: M,
): DeviceSourceRow[] {
  // Environments with devices off are left out: the switch above already says so.
  const active = members.filter((member) => member.settings?.enableDeviceSupport);
  const holdersOf = (has: (member: DeviceSourceMember) => boolean) =>
    new Set(members.filter(has).map((member) => member.environmentId));

  const local: DeviceSourceRow = {
    key: "local",
    kind: "local",
    shared: false,
    title: resolve(msg("Local simulators")),
    description:
      members.length > 1
        ? resolve(msg("Simulators and emulators installed on each environment's own machine."))
        : resolve(msg("Simulators and emulators installed on this environment's machine.")),
    environments: active.map((member) => {
      const host = member.state?.hosts.find((candidate) => candidate.kind === "local");
      const status = hostStatus(member.state, host?.id ?? "", resolve);
      return {
        environmentId: member.environmentId,
        label: member.label,
        added: true,
        platforms: host?.platforms,
        status: status?.tone === "error" ? { ...status, retry: {} } : status,
      };
    }),
    host: null,
    holders: new Set(active.map((member) => member.environmentId)),
    hostIds: new Set(),
    editable: false,
  };

  const grouped = groupDeviceHosts(
    members.map((member) => ({
      environmentId: member.environmentId,
      label: member.label,
      hosts: member.settings?.deviceHosts ?? [],
    })),
  );
  const sshGroups =
    grouped ??
    // Hosts that cannot be matched across environments stay one row per environment.
    members.flatMap((member) =>
      (member.settings?.deviceHosts ?? []).map((host) => ({
        host,
        members: [{ environmentId: member.environmentId, label: member.label, host }],
      })),
    );
  const ssh = sshGroups.map((group): DeviceSourceRow => {
    const holders = new Set(group.members.map((member) => member.environmentId));
    const hostIds = new Set(group.members.map((member) => member.host.id));
    const testing = [...hostIds].some((id) => input.testing?.has(id));
    return {
      key: `ssh:${group.host.id}:${[...holders].join(",")}`,
      kind: "ssh",
      shared: true,
      title: group.host.label,
      description: group.host.target,
      environments: active.map((member) => {
        const held = group.members.find(
          (candidate) => candidate.environmentId === member.environmentId,
        );
        if (!held)
          return { environmentId: member.environmentId, label: member.label, added: false };
        const status: DeviceSourceStatus | undefined = testing
          ? { tone: "pending", label: resolve(msg("Testing connection")) }
          : hostStatus(member.state, held.host.id, resolve);
        return {
          environmentId: member.environmentId,
          label: member.label,
          added: true,
          platforms: hostPlatforms(member.state, held.host.id),
          status:
            status?.tone === "error" && member.state?.supportsHostRetry
              ? {
                  ...status,
                  label: resolve(msg("Can't connect")),
                  retry: { hostId: held.host.id },
                }
              : status,
        };
      }),
      host: group.host,
      holders,
      hostIds,
      only: grouped ? undefined : holders,
      editable: true,
    };
  });

  /** Expo hosts and Simlock pools keep one id everywhere, so the id alone groups them. */
  const byId = <Host extends EasDeviceHostConfig | SimlockDeviceHostConfig>(
    hostsOf: (member: DeviceSourceMember) => ReadonlyArray<Host>,
    describe: (host: Host) => string,
    editable: (member: DeviceSourceMember) => boolean,
  ) => {
    const hosts = new Map<string, Host>();
    for (const host of members.flatMap(hostsOf)) if (!hosts.has(host.id)) hosts.set(host.id, host);
    return [...hosts.values()].map((host): DeviceSourceRow => {
      const has = (member: DeviceSourceMember) =>
        hostsOf(member).some((candidate) => candidate.id === host.id);
      return {
        key: `${host.kind}:${host.id}`,
        kind: host.kind,
        shared: true,
        title: host.label,
        description: describe(host),
        environments: active.map((member) =>
          has(member)
            ? {
                environmentId: member.environmentId,
                label: member.label,
                added: true,
                platforms: hostPlatforms(member.state, host.id),
                // A blank token can still resolve to the machine's own, so the host's answer decides.
                status: hostStatus(member.state, host.id, resolve),
              }
            : { environmentId: member.environmentId, label: member.label, added: false },
        ),
        host,
        holders: holdersOf(has),
        hostIds: new Set([host.id]),
        editable: members.some((member) => has(member) && editable(member)),
      };
    });
  };
  return [
    local,
    ...ssh,
    ...byId(
      (member) => member.settings?.easDeviceHosts ?? [],
      (host) => easSessionLimits(host, resolve),
      () => true,
    ),
    ...byId(
      (member) => member.settings?.simlockDeviceHosts ?? [],
      (host) =>
        `${host.gatewayUrl.replace(/^https?:\/\//, "")} · ${simlockLeaseLimits(host, resolve)}`,
      (member) => !member.simlockLocked,
    ),
  ];
}
