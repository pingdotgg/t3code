import {
  NamespaceDeviceHostConfig,
  type NamespaceDeviceHostConfig as NamespaceDeviceHostConfigType,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const decodeNamespaceDeviceHost = Schema.decodeUnknownOption(NamespaceDeviceHostConfig);

export const newNamespaceDeviceHost = (
  id: string,
  resolve: MessageResolver = mSource,
): NamespaceDeviceHostConfigType => ({
  kind: "namespace",
  id,
  label: resolve(msg("Namespace Macs")),
});

/** The editor's fields, each optional one empty when unset. */
export interface NamespaceDeviceHostDraft {
  readonly label: string;
  readonly instanceId: string;
  readonly labelFilter: string;
  readonly nscBinary: string;
}

export const namespaceDeviceHostDraft = (
  host: NamespaceDeviceHostConfigType,
): NamespaceDeviceHostDraft => ({
  label: host.label,
  instanceId: host.instanceId ?? "",
  labelFilter: host.labelFilter ?? "",
  nscBinary: host.nscBinary ?? "",
});

/** The host a draft saves, with empty optional fields left unset, or why it cannot save. */
export function parseNamespaceDeviceHostDraft(
  id: string,
  draft: NamespaceDeviceHostDraft,
  resolve: MessageResolver = mSource,
): { readonly host: NamespaceDeviceHostConfigType } | { readonly problem: string } {
  const optional = (field: "instanceId" | "labelFilter" | "nscBinary") =>
    draft[field].trim() ? { [field]: draft[field].trim() } : {};
  const host = decodeNamespaceDeviceHost({
    kind: "namespace",
    id,
    label: draft.label.trim(),
    ...optional("instanceId"),
    ...optional("labelFilter"),
    ...optional("nscBinary"),
  });
  if (Option.isSome(host)) return { host: host.value };
  return { problem: resolve(msg("Give the host a label.")) };
}

/** Adds, replaces, or removes one Namespace host. */
export function updateNamespaceDeviceHosts(
  hosts: ReadonlyArray<NamespaceDeviceHostConfigType>,
  host: NamespaceDeviceHostConfigType,
  remove: boolean,
): ReadonlyArray<NamespaceDeviceHostConfigType> {
  if (remove) return hosts.filter((candidate) => candidate.id !== host.id);
  return hosts.some((candidate) => candidate.id === host.id)
    ? hosts.map((candidate) => (candidate.id === host.id ? host : candidate))
    : [...hosts, host];
}

/** Which running Macs the host opens. */
export function namespaceHostScope(
  host: NamespaceDeviceHostConfigType,
  resolve: MessageResolver = mSource,
) {
  if (host.instanceId) return resolve(msg`Instance ${{ instanceId: host.instanceId }}`);
  if (host.labelFilter)
    return resolve(msg`Running Macs labeled ${{ labelFilter: host.labelFilter }}`);
  return resolve(msg("Every running Mac nsc can reach"));
}
