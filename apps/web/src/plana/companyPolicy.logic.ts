import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { settingsHoldCredential } from "@t3tools/client-runtime/settings-credentials";
import {
  EnvironmentTheme,
  ManagedPolicyDocument,
  ProviderDriverKind,
  type ManagedPolicyLimits,
  type ManagedPolicyUi,
  type ManagedProviderInstance,
} from "@t3tools/contracts";
import {
  validateManagedClientSettings,
  validateManagedServerSettings,
} from "@t3tools/shared/managedPolicySettings";
import type { AuditLogEntry } from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { ManagedSettingRef } from "../components/settings/managedPolicyEdit.logic";
import { m } from "../i18n/messages";
import { CLIENT_SETTING_ADMIN, SERVER_SETTING_ADMIN } from "./policyAdminSettings";

/** A change to some fields, where `undefined` removes one. */
export type FieldPatch<A> = { readonly [K in keyof A]?: A[K] | undefined };

export type RemoteAuditRow = AuditLogEntry;

export interface ControlPlaneConnection {
  /** The policy service origin, from `resolvePolicyApiUrl`. */
  readonly apiUrl: string;
  /** The Clerk organization id; the policy service only accepts a token for this organization. */
  readonly orgId: string;
  /** The signed-in admin's Clerk token for `orgId`, or null when nobody is signed in. */
  readonly getBearerToken: () => Promise<string | null>;
}

export interface CompanyPolicyState {
  readonly document: ManagedPolicyDocument;
  /** For `If-Match`, so a save never overwrites a version this admin hasn't seen. */
  readonly etag: string;
  readonly version: number;
  readonly auditEntries: ReadonlyArray<RemoteAuditRow>;
}

const SETTING_BY_ROW = new Map<string, ManagedSettingRef>([
  ...Object.entries(SERVER_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "server", key }] as const,
  ),
  ...Object.entries(CLIENT_SETTING_ADMIN).map(
    ([key, rowId]) => [rowId, { scope: "client", key }] as const,
  ),
]);
const SETTING_BY_KEY = new Map<string, ManagedSettingRef>(
  [...SETTING_BY_ROW.values()].map((ref) => [ref.key, ref]),
);

/** The setting an admin manages from a Settings row, or null when that row isn't manageable. */
export function settingForRow(rowId: string | undefined): ManagedSettingRef | null {
  return rowId === undefined ? null : (SETTING_BY_ROW.get(rowId) ?? null);
}

export function settingForKey(key: string): ManagedSettingRef | null {
  return SETTING_BY_KEY.get(key) ?? null;
}

function compactSection<T extends Record<string, unknown>>(
  current: T | undefined,
  patch: FieldPatch<T>,
): T | undefined {
  const entries = Object.entries({ ...current, ...patch }).filter(
    ([, value]) => value !== undefined,
  );
  return entries.length === 0 ? undefined : (Object.fromEntries(entries) as T);
}

export function withUi(
  document: ManagedPolicyDocument,
  patch: FieldPatch<ManagedPolicyUi>,
): ManagedPolicyDocument {
  const ui = compactSection(document.ui, patch);
  const { ui: _old, ...rest } = document;
  return ui === undefined ? rest : { ...rest, ui };
}

export function withLimits(
  document: ManagedPolicyDocument,
  patch: FieldPatch<ManagedPolicyLimits>,
): ManagedPolicyDocument {
  const limits = compactSection(document.limits, patch);
  const { limits: _old, ...rest } = document;
  return limits === undefined ? rest : { ...rest, limits };
}

/** Restricts allowed provider drivers, or clears the restriction with `undefined`. */
function withAllowedDrivers(
  document: ManagedPolicyDocument,
  allowedDrivers: readonly [ProviderDriverKind, ...ProviderDriverKind[]] | undefined,
): ManagedPolicyDocument {
  const { allowedDrivers: _old, ...providers } = document.limits?.providers ?? {};
  const next = allowedDrivers === undefined ? providers : { ...providers, allowedDrivers };
  return withLimits(document, {
    providers: Object.keys(next).length === 0 ? undefined : next,
  });
}

/**
 * Toggles `driver` in `limits.providers.allowedDrivers`. Never removes the last allowed driver
 * (the schema requires at least one), and clears `allowedDrivers` when every known driver is on.
 */
export function toggleAllowedDriver(
  document: ManagedPolicyDocument,
  driver: ProviderDriverKind,
  allowed: boolean,
  allDrivers: ReadonlyArray<ProviderDriverKind>,
): ManagedPolicyDocument {
  const current = document.limits?.providers?.allowedDrivers;
  if (allowed) {
    if (current === undefined) return document;
    const next = current.includes(driver) ? current : ([...current, driver] as const);
    const nextSet = new Set<ProviderDriverKind>(next);
    if (allDrivers.length > 0 && allDrivers.every((candidate) => nextSet.has(candidate))) {
      return withAllowedDrivers(document, undefined);
    }
    return withAllowedDrivers(document, [next[0], ...next.slice(1)]);
  }
  const base = current ?? allDrivers;
  const remaining = base.filter((candidate) => candidate !== driver);
  const first = remaining[0];
  if (first === undefined) return document;
  return withAllowedDrivers(document, [first, ...remaining.slice(1)]);
}

/** Upserts `theme` into `document.themes` (by id) and locks `defaultTheme` to it. */
export function withPublishedTheme(
  document: ManagedPolicyDocument,
  theme: EnvironmentTheme,
): ManagedPolicyDocument {
  const others = (document.themes ?? []).filter((candidate) => candidate.id !== theme.id);
  return {
    ...document,
    themes: [...others, theme],
    settings: {
      ...document.settings,
      defaultTheme: { value: theme.id, locked: true },
    },
  };
}

/** Pins `driver` to `instance`, or unpins it with `undefined`. */
export function withProviderInstance(
  document: ManagedPolicyDocument,
  driver: string,
  instance: ManagedProviderInstance | undefined,
): ManagedPolicyDocument {
  const { [driver]: _removed, ...others }: Readonly<Record<string, ManagedProviderInstance>> =
    document.limits?.providers?.instances ?? {};
  const instances = instance === undefined ? others : { ...others, [driver]: instance };
  const { instances: _old, ...providers } = document.limits?.providers ?? {};
  const next = Object.keys(instances).length === 0 ? providers : { ...providers, instances };
  return withLimits(document, {
    providers: Object.keys(next).length === 0 ? undefined : next,
  });
}

const decodeDocumentStrictExit = Schema.decodeUnknownExit(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

const PINNED_CONFIG_FIELDS = [
  "binaryPath",
  "launchArgs",
  "authMethod",
  "gcpProject",
  "gcpLocation",
] as const;

function providerLimitsProblem(
  providers: NonNullable<ManagedPolicyDocument["limits"]>["providers"],
): string | undefined {
  if (providers === undefined) return undefined;
  for (const driver of providers.allowedDrivers ?? []) {
    if (driver !== "grok" && providerClients.get(driver) === undefined) {
      return `"${driver}" in allowedDrivers is not a known provider`;
    }
  }
  for (const [rawDriver, pin] of Object.entries(providers.instances ?? {})) {
    if (rawDriver === "grok") continue;
    const driver = ProviderDriverKind.make(rawDriver);
    const client = providerClients.get(driver);
    if (client === undefined) {
      return `"${driver}" in instances is not a known provider`;
    }
    const unsupported = PINNED_CONFIG_FIELDS.find(
      (field) => pin[field] !== undefined && !(field in client.settingsSchema.fields),
    );
    if (unsupported !== undefined) {
      return `the ${client.label} provider has no ${unsupported} setting`;
    }
    // Check case-insensitively so policies remain valid on Windows hosts as well as POSIX.
    const names = (pin.environment ?? []).map((variable) => variable.name.toUpperCase());
    if (new Set(names).size !== names.length) {
      return `instances.${driver}.environment repeats a variable`;
    }
  }
  return undefined;
}

/** Why the policy service would refuse `document`, checked with the same validators. */
export function policyDocumentProblem(document: ManagedPolicyDocument): string | undefined {
  if (Exit.isFailure(decodeDocumentStrictExit(document))) {
    return m(msg("The policy has a value that is not valid."));
  }
  const server = validateManagedServerSettings(
    document.settings ?? {},
    document.limits?.maxRuntimeMode,
    { hasCredential: settingsHoldCredential },
  );
  if (server._tag === "Invalid") return server.reason;
  const client = validateManagedClientSettings(document.clientSettings ?? {});
  if (client._tag === "Invalid") return client.reason;
  return providerLimitsProblem(document.limits?.providers);
}
