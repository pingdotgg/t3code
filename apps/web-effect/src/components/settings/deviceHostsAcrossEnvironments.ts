import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SshDeviceHostConfig } from "@t3tools/contracts/device";
import { msg } from "gt-i18n";

import type { DeviceHostsMember } from "../../queries/settings/GetDeviceHostsAcrossEnvironments.ts";

// apps/web's deviceHostsSettings.logic and DeviceSourcesSettings: one row per device source
// across the selected environments, and one settings patch per environment when it changes.

/** A source and the environments that hold it. */
export interface HeldHost<A> {
  readonly host: A;
  readonly holders: ReadonlyArray<EnvironmentId>;
  /** Each holder's own id for it: a matched SSH host keeps the id it has on each machine. */
  readonly ids: Readonly<Record<string, string>>;
}

const destination = (host: SshDeviceHostConfig) =>
  JSON.stringify([host.target, host.port, host.identityFile]);

/**
 * apps/web's groupDeviceHosts: SSH hosts with the same destination and configuration become one
 * row. Null when identities are ambiguous, so each machine keeps its own list.
 */
export function groupSshHosts(
  members: ReadonlyArray<DeviceHostsMember>,
): ReadonlyArray<HeldHost<SshDeviceHostConfig>> | null {
  const groups = new Map<
    string,
    { host: SshDeviceHostConfig; holders: Array<EnvironmentId>; ids: Record<string, string> }
  >();
  const identities = new Map<string, string>();
  for (const member of members) {
    const destinations = new Set<string>();
    for (const host of member.hosts.ssh) {
      const key = destination(host);
      const configuration = JSON.stringify([host.label, host.target, host.port, host.identityFile]);
      const previousConfiguration = identities.get(host.id);
      const group = groups.get(key);
      if (
        destinations.has(key) ||
        (previousConfiguration !== undefined && previousConfiguration !== configuration) ||
        (group !== undefined && group.host.label !== host.label)
      ) {
        return null;
      }
      destinations.add(key);
      identities.set(host.id, configuration);
      if (group) {
        group.holders.push(member.environmentId);
        group.ids[member.environmentId] = host.id;
      } else
        groups.set(key, {
          host,
          holders: [member.environmentId],
          ids: { [member.environmentId]: host.id },
        });
    }
  }
  return [...groups.values()];
}

/** SSH rows: grouped where they match, else one row per environment's host. */
export function sshRows(members: ReadonlyArray<DeviceHostsMember>): {
  readonly grouped: boolean;
  readonly rows: ReadonlyArray<HeldHost<SshDeviceHostConfig>>;
} {
  const grouped = groupSshHosts(members);
  return grouped !== null
    ? { grouped: true, rows: grouped }
    : {
        grouped: false,
        rows: members.flatMap((member) =>
          member.hosts.ssh.map((host) => ({
            host,
            holders: [member.environmentId],
            ids: { [member.environmentId]: host.id },
          })),
        ),
      };
}

/** Expo or Simlock hosts by id: the first environment's copy, and every environment holding it. */
export function hostsById<A extends { readonly id: string }>(
  members: ReadonlyArray<DeviceHostsMember>,
  list: (member: DeviceHostsMember) => ReadonlyArray<A>,
): ReadonlyArray<HeldHost<A>> {
  const byId = new Map<
    string,
    { host: A; holders: Array<EnvironmentId>; ids: Record<string, string> }
  >();
  for (const member of members)
    for (const host of list(member)) {
      const held = byId.get(host.id);
      if (held) {
        held.holders.push(member.environmentId);
        held.ids[member.environmentId] = host.id;
      } else
        byId.set(host.id, {
          host,
          holders: [member.environmentId],
          ids: { [member.environmentId]: host.id },
        });
    }
  return [...byId.values()];
}

/**
 * Saving an edit to a host no list holds anymore would add it back or overwrite its replacement.
 * Another machine holds the same host under its own id only with the same name, as grouping
 * requires.
 */
export function sshHostRemoved(
  lists: ReadonlyArray<ReadonlyArray<SshDeviceHostConfig>>,
  original: SshDeviceHostConfig,
): boolean {
  return (
    lists.length > 0 &&
    !lists.some((hosts) =>
      hosts.some(
        (host) =>
          host.id === original.id ||
          (host.label === original.label && destination(host) === destination(original)),
      ),
    )
  );
}

/** True once no loaded environment lists the Expo host, so saving it would add it back. */
export function easHostRemoved(
  lists: ReadonlyArray<ReadonlyArray<{ readonly id: string }>>,
  id: string,
): boolean {
  return lists.length > 0 && !lists.some((hosts) => hosts.some((host) => host.id === id));
}

/**
 * apps/web's updateDeviceHosts: replaces the host saved under the original id or destination,
 * keeping that environment's id, or adds it. Several hosts sharing a destination can't be told
 * apart, so that environment's list must be edited on its own. `edited` is the host as the editor
 * opened it; without one, `host` is matched as it is.
 */
export function updateSshHosts(
  hosts: ReadonlyArray<SshDeviceHostConfig>,
  host: SshDeviceHostConfig,
  remove: boolean,
  edited?: SshDeviceHostConfig,
): { readonly hosts: ReadonlyArray<SshDeviceHostConfig> } | { readonly problem: string } {
  const original = edited ?? host;
  const same = (candidate: SshDeviceHostConfig, other: SshDeviceHostConfig) =>
    destination(candidate) === destination(other);
  const find = (target: SshDeviceHostConfig) => {
    const matches = hosts.filter((candidate) => same(candidate, target));
    return matches.length > 1 ? "ambiguous" : matches[0];
  };
  const byId = hosts.find((candidate) => candidate.id === original.id);
  const byOriginalDestination = byId === undefined ? find(original) : undefined;
  // An edited host found only by destination under another name was replaced, not renamed.
  if (
    edited !== undefined &&
    byOriginalDestination !== undefined &&
    byOriginalDestination !== "ambiguous" &&
    byOriginalDestination.label !== original.label
  )
    return { problem: msg("This device host no longer exists.") };
  const byOriginal = byId ?? byOriginalDestination;
  const existing = byOriginal ?? (remove ? undefined : find(host));
  if (existing === "ambiguous")
    return {
      problem: msg(
        "Multiple hosts match this SSH destination. Select the environment to edit its hosts.",
      ),
    };
  if (remove) return { hosts: hosts.filter((candidate) => candidate.id !== existing?.id) };
  return {
    hosts: existing
      ? hosts.map((candidate) =>
          candidate.id === existing.id ? { ...host, id: existing.id } : candidate,
        )
      : [...hosts, host],
  };
}

/** apps/web's updateEasDeviceHosts and updateSimlockDeviceHosts: replace by id, or add. */
export function replaceById<A extends { readonly id: string }>(
  hosts: ReadonlyArray<A>,
  host: A,
  remove: boolean,
): ReadonlyArray<A> {
  if (remove) return hosts.filter((candidate) => candidate.id !== host.id);
  return hosts.some((candidate) => candidate.id === host.id)
    ? hosts.map((candidate) => (candidate.id === host.id ? host : candidate))
    : [...hosts, host];
}
