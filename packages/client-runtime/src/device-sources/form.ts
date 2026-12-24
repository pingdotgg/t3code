import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceHostConfig,
  EasDeviceHostConfig,
  SimlockDeviceHostConfig,
  SshDeviceHostConfig,
} from "@t3tools/contracts/device";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import * as Option from "effect/Option";
import { type M, msg } from "gt-i18n";

import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "../secretRequest.ts";
import { parseDeviceHostDraft } from "./connectionChecks.ts";
import {
  easDeviceHostRemoved,
  newEasDeviceHost,
  parseEasDeviceHostDraft,
  updateEasDeviceHosts,
} from "./easHosts.ts";
import type { DeviceSourceMember, DeviceSourceRow } from "./rows.ts";
import {
  newSimlockDeviceHost,
  planSimlockDeviceHostSave,
  type SimlockTokenEntry,
  updateSimlockDeviceHosts,
} from "./simlockHosts.ts";
import { deviceHostRemoved, updateDeviceHosts } from "./sshHosts.ts";

export type DeviceSourceKind = DeviceHostConfig["kind"];

/** A token field: what was typed, and whether a stored token was cleared. */
export interface DeviceTokenDraft {
  readonly secret: SecretSettingDraft;
  readonly stored: boolean;
}

/** A phone's form for one device source: text as typed, and tokens apart from it. */
export interface DeviceSourceForm {
  readonly kind: DeviceSourceKind;
  readonly fields: Readonly<Record<string, string>>;
  /** By environment for a Simlock pool; one, under `""`, for an Expo host. */
  readonly tokens: ReadonlyMap<EnvironmentId | "", DeviceTokenDraft>;
}

export interface DeviceSourceField {
  readonly key: string;
  readonly label: string;
  readonly placeholder?: string;
  /** Names are ordinary text; everything else is typed as is. */
  readonly keyboard: "text" | "verbatim" | "url" | "number";
}

/** A new source starts from here; its id is the only thing the form doesn't show. */
export function newDeviceSource(kind: DeviceSourceKind, id: string, resolve: M): DeviceHostConfig {
  switch (kind) {
    case "ssh":
      return { kind, id, label: "", target: "" };
    case "eas":
      return newEasDeviceHost(id, resolve);
    case "simlock":
      return newSimlockDeviceHost(id);
  }
}

const tokenDraft = (saved: SettingsSecretValue): DeviceTokenDraft => ({
  secret: secretSettingDraft(saved),
  stored: saved !== "",
});

const savedSimlockToken = (member: DeviceSourceMember, hostId: string) =>
  member.settings?.simlockDeviceHosts.find((host) => host.id === hostId)?.agentToken ?? "";

export function deviceSourceForm(
  host: DeviceHostConfig,
  members: ReadonlyArray<DeviceSourceMember>,
): DeviceSourceForm {
  switch (host.kind) {
    case "ssh":
      return {
        kind: host.kind,
        fields: {
          label: host.label,
          target: host.target,
          identityFile: host.identityFile ?? "",
          port: host.port === undefined ? "" : String(host.port),
        },
        tokens: new Map(),
      };
    case "eas":
      return {
        kind: host.kind,
        fields: {
          label: host.label,
          appId: host.appId ?? "",
          maxConcurrentSessions: String(host.maxConcurrentSessions),
          maxSessionMinutes: String(host.maxSessionMinutes),
          idleMinutes: String(host.idleMinutes),
        },
        tokens: new Map([["" as const, tokenDraft(host.accessToken)]]),
      };
    case "simlock":
      return {
        kind: host.kind,
        fields: {
          label: host.label,
          gatewayUrl: host.gatewayUrl,
          maxLeases: String(host.maxLeases),
          maxLeaseMinutes: String(host.maxLeaseMinutes),
        },
        tokens: new Map(
          members
            .filter((member) => !member.simlockLocked)
            .map((member) => [
              member.environmentId,
              tokenDraft(savedSimlockToken(member, host.id)),
            ]),
        ),
      };
  }
}

/** The text fields of a source's form, in order. Tokens and the Expo project have their own rows. */
export function deviceSourceFields(kind: DeviceSourceKind, resolve: M): DeviceSourceField[] {
  const name = resolve(msg("Name"));
  switch (kind) {
    case "ssh":
      return [
        { key: "label", label: name, keyboard: "text" },
        {
          key: "target",
          label: resolve(msg("SSH target")),
          placeholder: resolve(msg("user@host or alias")),
          keyboard: "verbatim",
        },
        {
          key: "identityFile",
          label: resolve(msg("Identity file")),
          placeholder: resolve(msg({ context: "may be left empty" })`Optional`),
          keyboard: "verbatim",
        },
        {
          key: "port",
          label: resolve(msg("Port")),
          placeholder: resolve(msg({ context: "may be left empty" })`Optional`),
          keyboard: "number",
        },
      ];
    case "eas":
      return [
        { key: "label", label: name, keyboard: "text" },
        {
          key: "maxConcurrentSessions",
          label: resolve(msg("Sessions at once")),
          placeholder: "1–20",
          keyboard: "number",
        },
        {
          key: "maxSessionMinutes",
          label: resolve(msg("Session minutes")),
          placeholder: "1–115",
          keyboard: "number",
        },
        {
          key: "idleMinutes",
          label: resolve(msg("Idle minutes")),
          placeholder: "1–60",
          keyboard: "number",
        },
      ];
    case "simlock":
      return [
        { key: "label", label: name, keyboard: "text" },
        {
          key: "gatewayUrl",
          label: resolve(msg("Gateway URL")),
          placeholder: "https://gateway.example.ts.net:4700",
          keyboard: "url",
        },
        {
          key: "maxLeases",
          label: resolve(msg("Devices at once")),
          placeholder: "1–20",
          keyboard: "number",
        },
        {
          key: "maxLeaseMinutes",
          label: resolve(msg("Lease minutes")),
          placeholder: "5–240",
          keyboard: "number",
        },
      ];
  }
}

const number = (text: string | undefined) => {
  const trimmed = text?.trim() ?? "";
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
};

/** What a token field saves, or undefined while its text isn't a reference of the picked source. */
export function deviceTokenEntry(
  token: DeviceTokenDraft | undefined,
  saved: SettingsSecretValue,
  sources: ReadonlyArray<SecretRequestSource>,
): SimlockTokenEntry | undefined {
  // An environment that joined after the form opened has no field, so its token isn't touched.
  if (token === undefined) return saved === "" ? { kind: "cleared" } : { kind: "saved" };
  if (isBlankSecretDraft(token.secret))
    return token.stored && !isSecretReference(saved) ? { kind: "saved" } : { kind: "cleared" };
  const value = secretSettingDraftValue(token.secret, sources);
  if (value === undefined) return undefined;
  if (typeof value === "string") return { kind: "new", value: value.trim() };
  return isSecretReference(saved) &&
    saved.provider === value.provider &&
    saved.reference === value.reference
    ? { kind: "saved" }
    : { kind: "new", value };
}

export interface DeviceSourceSave {
  readonly original: DeviceHostConfig;
  readonly isNew: boolean;
  /** Limits the save to these environments, for a host that differs between them. */
  readonly only?: ReadonlySet<EnvironmentId> | undefined;
  readonly form: DeviceSourceForm;
  readonly members: ReadonlyArray<DeviceSourceMember>;
  readonly sourcesOf: (environmentId: EnvironmentId | "") => ReadonlyArray<SecretRequestSource>;
}

/** The SSH host the form describes, or null while it isn't complete. */
export function sshHostFromForm(
  original: DeviceHostConfig,
  fields: DeviceSourceForm["fields"],
): SshDeviceHostConfig | null {
  const target = fields.target?.trim() ?? "";
  return Option.getOrNull(
    parseDeviceHostDraft({
      kind: "ssh",
      id: original.id,
      label: fields.label?.trim() || target,
      target,
      ...(fields.identityFile?.trim() ? { identityFile: fields.identityFile } : {}),
      ...(fields.port?.trim() ? { port: number(fields.port) } : {}),
    }),
  );
}

type Settled =
  | { readonly problem: string }
  | {
      readonly patches: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly patch: ServerSettingsPatch;
      }>;
    };

/** The settings each environment saves for a form, or the first thing wrong with it. */
export function planDeviceSourceSave(input: DeviceSourceSave, resolve: M): Settled {
  const { original, form, isNew } = input;
  const { fields } = form;
  const label = fields.label?.trim() ?? "";
  const members = input.members.filter(
    (member) => !input.only || input.only.has(member.environmentId),
  );
  const gone = { problem: resolve(msg("This device host no longer exists.")) };
  if (members.length === 0) return { problem: resolve(msg("This environment is not connected.")) };
  if (!label) return { problem: resolve(msg("Give the host a name.")) };
  switch (original.kind) {
    case "ssh": {
      const host = sshHostFromForm(original, fields);
      if (!host)
        return { problem: resolve(msg("Enter an SSH target without spaces, and a port.")) };
      const lists = members.flatMap((member) =>
        member.settings ? [member.settings.deviceHosts] : [],
      );
      if (!isNew && deviceHostRemoved(lists, original)) return gone;
      return {
        patches: members.map((member) => ({
          environmentId: member.environmentId,
          patch: {
            deviceHosts: updateDeviceHosts(
              member.settings?.deviceHosts ?? [],
              host,
              false,
              isNew ? undefined : original,
            ),
          },
        })),
      };
    }
    case "eas": {
      const entry = deviceTokenEntry(
        form.tokens.get(""),
        original.accessToken,
        input.sourcesOf(""),
      );
      if (!entry) return { problem: resolve(msg("Enter a valid secret reference.")) };
      // The one field was empty from the start, which says nothing about the other environments.
      const untouched = entry.kind === "cleared" && original.accessToken === "";
      const { appId: _, ...rest } = original;
      const next: EasDeviceHostConfig = {
        ...rest,
        label,
        ...(fields.appId ? { appId: fields.appId } : {}),
        maxConcurrentSessions: number(fields.maxConcurrentSessions),
        maxSessionMinutes: number(fields.maxSessionMinutes),
        idleMinutes: number(fields.idleMinutes),
        accessToken:
          entry.kind === "saved" ? original.accessToken : entry.kind === "new" ? entry.value : "",
      };
      const host = Option.getOrNull(parseEasDeviceHostDraft(next));
      if (!host)
        return {
          problem:
            next.maxSessionMinutes > 0 && next.idleMinutes >= next.maxSessionMinutes
              ? resolve(msg("Idle minutes must be smaller than session minutes."))
              : resolve(msg("Keep the limits within the ranges shown.")),
        };
      const lists = members.flatMap((member) =>
        member.settings ? [member.settings.easDeviceHosts] : [],
      );
      if (!isNew && easDeviceHostRemoved(lists, original.id)) return gone;
      return {
        patches: members.map((member) => ({
          environmentId: member.environmentId,
          patch: {
            easDeviceHosts: updateEasDeviceHosts(
              member.settings?.easDeviceHosts ?? [],
              host,
              false,
              !isNew && (entry.kind === "saved" || untouched),
            ),
          },
        })),
      };
    }
    case "simlock": {
      const environments = members
        .filter((member) => !member.simlockLocked)
        .map((member) => ({
          environmentId: member.environmentId,
          label: member.label,
          hosts: member.settings?.simlockDeviceHosts ?? [],
        }));
      const tokens = new Map<EnvironmentId, SimlockTokenEntry>();
      for (const member of members) {
        const { environmentId } = member;
        const token = form.tokens.get(environmentId);
        const saved = savedSimlockToken(member, original.id);
        const entry = deviceTokenEntry(token, saved, input.sourcesOf(environmentId));
        if (!entry) return { problem: resolve(msg("Enter a valid secret reference.")) };
        tokens.set(environmentId, entry);
      }
      const host: SimlockDeviceHostConfig = {
        ...original,
        label,
        gatewayUrl: fields.gatewayUrl?.trim() ?? "",
        maxLeases: number(fields.maxLeases),
        maxLeaseMinutes: number(fields.maxLeaseMinutes),
      };
      const plan = planSimlockDeviceHostSave(environments, host, tokens, resolve);
      if ("problem" in plan) return plan;
      return {
        patches: plan.patches.map(({ environmentId, hosts }) => ({
          environmentId,
          patch: { simlockDeviceHosts: hosts },
        })),
      };
    }
  }
}

/** Removes a source from every environment that has it. */
export function planDeviceSourceRemoval(
  row: Pick<DeviceSourceRow, "host" | "holders">,
  members: ReadonlyArray<DeviceSourceMember>,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch }> {
  const { host } = row;
  if (host === null) return [];
  const without = (settings: DeviceSourceMember["settings"]): ServerSettingsPatch => {
    switch (host.kind) {
      case "ssh":
        return { deviceHosts: updateDeviceHosts(settings?.deviceHosts ?? [], host, true) };
      case "eas":
        return { easDeviceHosts: updateEasDeviceHosts(settings?.easDeviceHosts ?? [], host, true) };
      case "simlock":
        return {
          simlockDeviceHosts: updateSimlockDeviceHosts(
            settings?.simlockDeviceHosts ?? [],
            host,
            true,
          ),
        };
    }
  };
  return members
    .filter(
      (member) =>
        row.holders.has(member.environmentId) && !(host.kind === "simlock" && member.simlockLocked),
    )
    .map((member) => ({
      environmentId: member.environmentId,
      patch: without(member.settings),
    }));
}
