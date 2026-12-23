import {
  EasDeviceHostConfig,
  type EasDeviceHostConfig as EasDeviceHostConfigType,
} from "@t3tools/contracts/device";
import * as Schema from "effect/Schema";
import { mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export const parseEasDeviceHostDraft = Schema.decodeUnknownOption(EasDeviceHostConfig);

export const newEasDeviceHost = (
  id: string,
  resolve: MessageResolver = mSource,
): EasDeviceHostConfigType => ({
  kind: "eas",
  id,
  label: resolve(msg("Expo Simulators")),
  accessToken: "",
  maxSessionMinutes: 30,
  idleMinutes: 10,
  maxConcurrentSessions: 2,
});

/** Adds, replaces, or removes one Expo host. */
/**
 * With `keepToken`, the environment keeps the token it holds: a saved token arrives redacted, and
 * one environment's token says nothing about another's. One new to the host uses its own Expo login.
 */
export function updateEasDeviceHosts(
  hosts: ReadonlyArray<EasDeviceHostConfigType>,
  host: EasDeviceHostConfigType,
  remove: boolean,
  keepToken = false,
): ReadonlyArray<EasDeviceHostConfigType> {
  if (remove) return hosts.filter((candidate) => candidate.id !== host.id);
  const existing = hosts.find((candidate) => candidate.id === host.id);
  const next = keepToken ? { ...host, accessToken: existing?.accessToken ?? "" } : host;
  return existing
    ? hosts.map((candidate) => (candidate.id === host.id ? next : candidate))
    : [...hosts, next];
}

/** True once no loaded environment lists the host, so saving it would add it back. */
export function easDeviceHostRemoved(
  lists: ReadonlyArray<ReadonlyArray<EasDeviceHostConfigType>>,
  id: string,
) {
  return lists.length > 0 && !lists.some((hosts) => hosts.some((host) => host.id === id));
}

export function easSessionLimits(
  host: EasDeviceHostConfigType,
  resolve: MessageResolver = mSource,
) {
  return resolve(
    msg`Up to ${plural(
      { sessions: host.maxConcurrentSessions },
      {
        one: part`${{ sessions: host.maxConcurrentSessions }} session`,
        other: part`${{ sessions: host.maxConcurrentSessions }} sessions`,
      },
    )} at once, each stopped after ${{ maxMinutes: host.maxSessionMinutes }} min or ${{ idleMinutes: host.idleMinutes }} idle min`,
  );
}
