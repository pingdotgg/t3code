import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ManagedPolicyDocument,
  type ManagedPolicySetting,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { setNestedPath } from "@t3tools/shared/managedPolicySettings";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  CLIENT_SETTING_ADMIN,
  SERVER_SETTING_ADMIN,
  withPolicyEntry,
  withUi,
  type ManagedSettingRef,
} from "../../plana/companyPolicy.logic";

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

type ManagedSettingScope = ManagedSettingRef["scope"];

const policyField = (scope: ManagedSettingScope) =>
  scope === "server" ? ("settings" as const) : ("clientSettings" as const);

// Every settings field is a context-free codec, which the struct's field map doesn't say.
const fieldSchema = (ref: ManagedSettingRef): Schema.Codec<unknown, unknown> | undefined =>
  (
    (ref.scope === "server"
      ? ServerSettings.fields
      : ClientSettingsSchema.fields) as unknown as Readonly<
      Record<string, Schema.Codec<unknown, unknown>>
    >
  )[ref.key];

export type PolicyRule = "user" | "default" | "locked";

/** The rule on a setting, counting entries a hand-written policy sets on its fields. */
export function policyRule(document: ManagedPolicyDocument, ref: ManagedSettingRef): PolicyRule {
  const entries = Object.entries(document[policyField(ref.scope)] ?? {}).filter(
    ([path]) => path === ref.key || path.startsWith(`${ref.key}.`),
  );
  if (entries.length === 0) return "user";
  return entries.some(([, entry]) => entry.locked) ? "locked" : "default";
}

/**
 * Writes a Settings patch into the policy. Values are stored encoded, the way `settings.json`
 * holds them; an entry keeps its lock, and a new one starts as a default.
 */
export function withPolicyValues(
  document: ManagedPolicyDocument,
  patch: Readonly<Record<string, unknown>>,
  settingForKey: (key: string) => ManagedSettingRef | null,
): ManagedPolicyDocument {
  return Object.entries(patch).reduce((current, [key, value]) => {
    const ref = settingForKey(key);
    const schema = ref === null ? undefined : fieldSchema(ref);
    if (ref === null || schema === undefined || value === undefined) return current;
    const encoded = Schema.encodeUnknownExit(schema)(value);
    if (Exit.isFailure(encoded)) return current;
    return withPolicyEntry(current, ref, {
      value: encoded.value,
      locked: policyRule(current, ref) === "locked",
    });
  }, document);
}

// Entries on a setting's fields (`sidebarRowLayout.top`) land on its default, after any whole entry.
const decodedEntries = (
  entries: Readonly<Record<string, ManagedPolicySetting>> | undefined,
  scope: ManagedSettingScope,
  defaults: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const encoded = new Map<
    string,
    { readonly schema: Schema.Codec<unknown, unknown>; readonly value: unknown }
  >();
  const byDepth = Object.entries(entries ?? {}).toSorted(([a], [b]) => a.length - b.length);
  for (const [path, entry] of byDepth) {
    const [key = "", ...field] = path.split(".");
    const schema = fieldSchema({ scope, key });
    if (schema === undefined) continue;
    const builtIn = Schema.encodeUnknownExit(schema)(defaults[key]);
    const current = encoded.get(key);
    const base =
      current !== undefined ? current.value : Exit.isSuccess(builtIn) ? builtIn.value : undefined;
    encoded.set(key, { schema, value: setNestedPath(base, field, entry.value) });
  }
  return Object.fromEntries(
    [...encoded].flatMap(([key, { schema, value }]) => {
      const decoded = Schema.decodeUnknownExit(schema)(value);
      return Exit.isSuccess(decoded) ? [[key, decoded.value]] : [];
    }),
  );
};

/** What a new user of the organization starts with: built-in defaults under the policy's values. */
export function policyDraftSettings(document: ManagedPolicyDocument): UnifiedSettings {
  return {
    ...DEFAULT_CLIENT_SETTINGS,
    ...decodedEntries(document.clientSettings, "client", DEFAULT_CLIENT_SETTINGS),
    ...DEFAULT_SERVER_SETTINGS,
    ...decodedEntries(document.settings, "server", DEFAULT_SERVER_SETTINGS),
  } as UnifiedSettings;
}

export function withHiddenSetting(
  document: ManagedPolicyDocument,
  key: string,
  hidden: boolean,
): ManagedPolicyDocument {
  const rest = (document.ui?.hiddenSettings ?? []).filter((candidate) => candidate !== key);
  const next = hidden ? [...rest, key] : rest;
  return withUi(document, { hiddenSettings: next.length === 0 ? undefined : next });
}
