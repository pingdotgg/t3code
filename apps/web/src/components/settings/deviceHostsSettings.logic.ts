import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SshDeviceHostConfig } from "@t3tools/contracts/device";
import type { EnvironmentId, SshDeviceHostConfig } from "@t2code/contracts";
import { msg } from "gt-react";

import { translatableError } from "@t3tools/client-runtime/errors";

export interface DeviceHostEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly hosts: ReadonlyArray<SshDeviceHostConfig>;
}

export interface DeviceHostGroup {
  readonly host: SshDeviceHostConfig;
  readonly members: Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly host: SshDeviceHostConfig;
  }>;
}

/** Only combine matching configurations; ambiguous identities keep their machine's list. */
export function groupDeviceHosts(
  environments: ReadonlyArray<DeviceHostEnvironment>,
): ReadonlyArray<DeviceHostGroup> | null {
  const groups = new Map<string, DeviceHostGroup>();
  const identities = new Map<string, string>();
  for (const environment of environments) {
    const destinations = new Set<string>();
    for (const host of environment.hosts) {
      const destination = JSON.stringify([host.target, host.port, host.identityFile]);
      const configuration = JSON.stringify([host.label, host.target, host.port, host.identityFile]);
      const previousConfiguration = identities.get(host.id);
      const group = groups.get(destination);
      if (
        destinations.has(destination) ||
        (previousConfiguration !== undefined && previousConfiguration !== configuration) ||
        (group !== undefined && group.host.label !== host.label)
      ) {
        return null;
      }
      destinations.add(destination);
      identities.set(host.id, configuration);
      const member = {
        environmentId: environment.environmentId,
        label: environment.label,
        host,
      };
      if (group) group.members.push(member);
      else groups.set(destination, { host, members: [member] });
    }
  }
  return [...groups.values()];
}

const sameDestination = (candidate: SshDeviceHostConfig, other: SshDeviceHostConfig) =>
  candidate.target === other.target &&
  candidate.port === other.port &&
  candidate.identityFile === other.identityFile;

/**
 * Saving an edit to a host no list holds anymore would add it back or overwrite its replacement.
 * Another machine holds the same host under its own id only with the same name, as grouping requires.
 */
export function deviceHostRemoved(
  lists: ReadonlyArray<ReadonlyArray<SshDeviceHostConfig>>,
  original: SshDeviceHostConfig,
) {
  return (
    lists.length > 0 &&
    !lists.some((hosts) =>
      hosts.some(
        (host) =>
          host.id === original.id ||
          (host.label === original.label && sameDestination(host, original)),
      ),
    )
  );
}

export function updateDeviceHosts(
  hosts: ReadonlyArray<SshDeviceHostConfig>,
  host: SshDeviceHostConfig,
  remove: boolean,
  edited?: SshDeviceHostConfig,
): ReadonlyArray<SshDeviceHostConfig> {
  const original = edited ?? host;
  const findDestination = (destination: SshDeviceHostConfig) => {
    const matches = hosts.filter((candidate) => sameDestination(candidate, destination));
    if (matches.length > 1) {
      throw translatableError(
        msg("Multiple hosts match this SSH destination. Select the environment to edit its hosts."),
      );
    }
    return matches[0];
  };
  const byId = hosts.find((candidate) => candidate.id === original.id);
  const byOriginalDestination = byId ? undefined : findDestination(original);
  // An edited host found only by destination under another name was replaced, not renamed.
  if (edited && byOriginalDestination && byOriginalDestination.label !== original.label) {
    throw translatableError(msg("This device host no longer exists."));
  }
  const existing = byId ?? byOriginalDestination ?? (remove ? undefined : findDestination(host));
  if (remove) return hosts.filter((candidate) => candidate.id !== existing?.id);
  return existing
    ? hosts.map((candidate) =>
        candidate.id === existing.id ? { ...host, id: existing.id } : candidate,
      )
    : [...hosts, host];
}
