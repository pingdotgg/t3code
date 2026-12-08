import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ManagedPolicyDocument,
  type ManagedPolicySetting,
  type UnifiedSettings,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

export type ManagedSettingScope = "server" | "client";

/** A top-level setting a policy manages: `settings.<key>` or `clientSettings.<key>`. */
export interface ManagedSettingRef {
  readonly scope: ManagedSettingScope;
  readonly key: string;
}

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

export function policyEntry(
  document: ManagedPolicyDocument,
  ref: ManagedSettingRef,
): ManagedPolicySetting | undefined {
  return document[policyField(ref.scope)]?.[ref.key];
}

/** Sets one setting's entry, or removes it with `undefined` so users choose for themselves. */
export function withPolicyEntry(
  document: ManagedPolicyDocument,
  ref: ManagedSettingRef,
  entry: ManagedPolicySetting | undefined,
): ManagedPolicyDocument {
  const field = policyField(ref.scope);
  const { [ref.key]: _removed, ...rest } = document[field] ?? {};
  const next = entry === undefined ? rest : { ...rest, [ref.key]: entry };
  const { [field]: _old, ...others } = document;
  return Object.keys(next).length === 0 ? others : { ...others, [field]: next };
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
      locked: policyEntry(current, ref)?.locked ?? false,
    });
  }, document);
}

const decodedEntries = (
  entries: Readonly<Record<string, ManagedPolicySetting>> | undefined,
  scope: ManagedSettingScope,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(entries ?? {}).flatMap(([key, entry]) => {
      const schema = fieldSchema({ scope, key });
      if (schema === undefined) return [];
      const decoded = Schema.decodeUnknownExit(schema)(entry.value);
      return Exit.isSuccess(decoded) ? [[key, decoded.value]] : [];
    }),
  );

/** What a new user of the organization starts with: built-in defaults under the policy's values. */
export function policyDraftSettings(document: ManagedPolicyDocument): UnifiedSettings {
  return {
    ...DEFAULT_CLIENT_SETTINGS,
    ...decodedEntries(document.clientSettings, "client"),
    ...DEFAULT_SERVER_SETTINGS,
    ...decodedEntries(document.settings, "server"),
  } as UnifiedSettings;
}

export function withHiddenSetting(
  document: ManagedPolicyDocument,
  key: string,
  hidden: boolean,
): ManagedPolicyDocument {
  const { hiddenSettings = [], ...ui } = document.ui ?? {};
  const rest = hiddenSettings.filter((candidate) => candidate !== key);
  const next = hidden ? [...rest, key] : rest;
  return { ...document, ui: next.length === 0 ? ui : { ...ui, hiddenSettings: next } };
}
