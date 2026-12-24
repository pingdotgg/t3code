import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@t3tools/client-runtime/provider-instance-ids";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { acceptsSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  ProviderInstanceEnvironmentVariableName,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
} from "@t3tools/contracts/providerInstance";
import {
  isManagedDriverAllowed,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import { isSecretSetting, resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { type SecretReference } from "@t3tools/contracts/secretReference";
import {
  readCustomModelEntries,
  toCustomModelSetting,
  type CustomModelDefinition,
} from "@t3tools/shared/model";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";

import type { AgentsEnvironment, AgentsLiveProvider } from "../../domain/settings/AgentsModel.ts";
import type { ManualRefreshStamp } from "./AgentsProvidersState.ts";

export type ProviderClientDefinition = (typeof providerClients.definitions)[number];

export interface AgentsProviderRow {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  /** The configured instance, or the bare driver for a default slot nobody configured. */
  readonly instance: ProviderInstanceConfig;
  readonly isDefault: boolean;
  readonly isDirty: boolean;
  readonly enabled: boolean;
  readonly displayName: string;
  readonly driverLabel: string;
  readonly definition: ProviderClientDefinition | undefined;
  readonly live: AgentsLiveProvider | undefined;
}

const ALWAYS_LISTED_DRIVERS = new Set(["codex", "claudeAgent"]);

export const providerDefinition = (driver: string): ProviderClientDefinition | undefined =>
  providerClients.definitions.find((definition) => definition.driverKind === driver);

/** Mirrors the React panel: default slots first in driver order, then custom instances. */
export function buildProviderRows(
  environment: AgentsEnvironment,
  targetInstanceId: ProviderInstanceId | null = null,
): ReadonlyArray<AgentsProviderRow> {
  const live = new Map(environment.providers.map((provider) => [provider.instanceId, provider]));
  const instances = environment.providerInstances;
  const visible = providerClients.definitions.filter(
    (definition) =>
      definition.driverKind !== "cursor" ||
      live.has(defaultInstanceIdForDriver(definition.driverKind)),
  );
  const rows: Array<AgentsProviderRow> = [];
  const makeRow = (
    instanceId: ProviderInstanceId,
    driver: string,
    explicit: ProviderInstanceConfig | undefined,
    isDefault: boolean,
  ): AgentsProviderRow => {
    const definition = providerDefinition(driver);
    const instance = explicit ?? { driver: ProviderDriverKind.make(driver) };
    const driverLabel = definition?.label ?? driver;
    return {
      instanceId,
      driver,
      instance,
      isDefault,
      isDirty: isDefault && explicit !== undefined,
      enabled: resolveProviderInstanceEnabled(instance),
      displayName: instance.displayName?.trim() || driverLabel,
      driverLabel,
      definition,
      live: live.get(instanceId),
    };
  };

  const visibleDrivers = new Set<string>(visible.map((definition) => definition.driverKind));
  for (const definition of visible) {
    const driver = definition.driverKind;
    const defaultId = defaultInstanceIdForDriver(driver);
    const explicit = instances[defaultId];
    const hasDefaultSlot = definition.hasDefaultInstance !== false || explicit !== undefined;
    // An instance of another driver can own this id; it is listed under its own driver.
    const slotTakenByOtherDriver = explicit !== undefined && explicit.driver !== driver;
    if (
      hasDefaultSlot &&
      !slotTakenByOtherDriver &&
      (ALWAYS_LISTED_DRIVERS.has(driver) ||
        explicit !== undefined ||
        resolveProviderInstanceEnabled(explicit ?? { driver }) ||
        defaultId === targetInstanceId)
    ) {
      rows.push(makeRow(defaultId, driver, explicit, true));
    }
    for (const [id, instance] of Record.toEntries(instances)) {
      if (id === defaultId || instance.driver !== driver) continue;
      rows.push(makeRow(id, driver, instance, false));
    }
  }
  for (const [id, instance] of Record.toEntries(instances)) {
    if (visibleDrivers.has(instance.driver)) continue;
    rows.push(makeRow(id, instance.driver, instance, false));
  }
  return rows;
}

export type AgentsStatusKey = "disabled" | "error" | "neutral" | "ready" | "warning";

export const STATUS_DOT_CLASS: Record<AgentsStatusKey, string> = {
  disabled: "bg-muted-foreground/50",
  error: "bg-destructive",
  neutral: "bg-muted-foreground",
  ready: "bg-success",
  warning: "bg-warning",
};

function isAntigravitySignInUnchecked(provider: AgentsLiveProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.status === "warning" &&
    provider.authStatus === "unknown" &&
    (provider.authType === null ||
      provider.authType === "oauth-personal" ||
      provider.authType === "oauth-business")
  );
}

export function providerStatusKey(row: AgentsProviderRow): AgentsStatusKey {
  if (!row.enabled) return "disabled";
  const provider = row.live;
  if (provider && !provider.enabled) return "disabled";
  if (provider && isAntigravitySignInUnchecked(provider)) return "neutral";
  const status = provider?.status ?? "warning";
  return status === "ready" || status === "error" || status === "disabled" ? status : "warning";
}

function authLabel(provider: AgentsLiveProvider, resolve: M): string | null {
  if (provider.authType === "customEndpoint") return resolve(msg("Custom API endpoint"));
  return provider.authLabel ?? provider.authType;
}

export function providerSummary(
  row: AgentsProviderRow,
  resolve: M = mSource,
): {
  readonly headline: string;
  readonly detail: string | null;
} {
  const provider = row.live;
  const disabled = resolve(msg({ context: "provider status" })`Disabled`);
  if (!row.enabled) return { headline: disabled, detail: null };
  if (!provider) {
    return {
      headline: resolve(msg("Checking provider status")),
      detail: resolve(
        msg("Waiting for the server to report installation and authentication details."),
      ),
    };
  }
  if (!provider.enabled || provider.status === "disabled") {
    return {
      headline: disabled,
      detail:
        provider.message ??
        resolve(msg("This provider is installed but disabled for new sessions in T3 Code.")),
    };
  }
  // apps/web's welcomeAgentState "checking": an ACP agent that is not prepared looks the same.
  if (
    !provider.installed &&
    provider.status === "warning" &&
    provider.authStatus === "unknown" &&
    provider.driver !== "acpRegistry"
  ) {
    return { headline: resolve(msg("Checking provider status")), detail: provider.message };
  }
  if (!provider.installed) {
    return {
      headline: resolve(msg({ context: "provider status, CLI is missing" })`Not found`),
      detail: provider.message ?? resolve(msg("CLI not detected on PATH.")),
    };
  }
  const method = authLabel(provider, resolve);
  if (provider.authStatus === "unauthenticated") {
    return {
      headline: method
        ? resolve(msg`Not authenticated · ${{ method }}`)
        : resolve(msg("Not authenticated")),
      detail: provider.message,
    };
  }
  if (isAntigravitySignInUnchecked(provider)) {
    return { headline: resolve(msg("Installed · Sign-in not checked")), detail: provider.message };
  }
  if (provider.status === "warning") {
    return {
      headline: resolve(msg("Needs attention")),
      detail:
        provider.message ??
        resolve(msg("The provider is installed, but the server could not fully verify it.")),
    };
  }
  if (provider.status === "error") {
    return {
      headline: resolve(msg({ context: "provider status" })`Unavailable`),
      detail: provider.message ?? resolve(msg("The provider failed its startup checks.")),
    };
  }
  if (provider.authStatus === "authenticated") {
    return {
      headline: method
        ? resolve(msg`Authenticated · ${{ method }}`)
        : resolve(msg("Authenticated")),
      detail: provider.message,
    };
  }
  return {
    headline: resolve(msg({ context: "provider status" })`Available`),
    detail: provider.message,
  };
}

export function providerVersionLabel(version: string | null | undefined): string | null {
  if (!version) return null;
  const antigravity = /^agy_acp_server_(\d{4})(\d{2})(\d{2})_\d+(?:_(\w+))?$/.exec(version);
  if (antigravity) {
    const [, year, month, day, candidate] = antigravity;
    return `${year}-${month}-${day}${candidate ? ` ${candidate}` : ""}`;
  }
  return /^\d/.test(version) ? `v${version}` : version;
}

export function isProviderUpdateRunning(row: AgentsProviderRow): boolean {
  return row.live?.updateStatus === "queued" || row.live?.updateStatus === "running";
}

export function nextInstanceId(
  driver: string,
  label: string,
  environment: AgentsEnvironment,
): ProviderInstanceId {
  const existing = new Set<string>([
    ...Object.keys(environment.providerInstances),
    ...environment.providers.map((provider) => provider.instanceId),
  ]);
  // A new instance's id is minted here, from its label.
  return ProviderInstanceId.make(
    deriveAvailableInstanceId((candidate) => deriveInstanceId(driver, candidate), label, existing),
  );
}

/** apps/web's AddProviderInstanceDialog: the driver's own label keeps the bare driver id. */
export function addDialogInstanceId(
  driver: string,
  label: string,
  driverLabel: string,
  environment: AgentsEnvironment,
): string {
  const existing = new Set(["codex", "claudeAgent", ...Object.keys(environment.providerInstances)]);
  return deriveAvailableInstanceId(
    (candidate) =>
      !candidate.trim() || candidate === driverLabel ? driver : deriveInstanceId(driver, candidate),
    label,
    existing,
  );
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export function addDialogInstanceIdError(
  m: M,
  id: string,
  environment: AgentsEnvironment,
): string | null {
  if (id.length === 0) return m(msg("Instance ID is required."));
  if (id.length > 64) return m(msg("Instance ID must be 64 characters or fewer."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return m(
      msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
    );
  }
  if (id === "codex" || id === "claudeAgent" || id in environment.providerInstances) {
    return m(msg`An instance named '${{ id }}' already exists.`);
  }
  return null;
}

export interface AgentsRuntimeField {
  readonly key: string;
  readonly label: string;
  readonly description: string | null;
  readonly placeholder: string | null;
  readonly control: "text" | "password" | "textarea" | "switch" | "select";
  readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  /** Stored apart from settings; the server returns a placeholder once one is saved. */
  readonly secret: boolean;
  /** Can read its value from a secret provider instead of a typed value. */
  readonly acceptsSecretReference: boolean;
  readonly clearWhenEmpty: "omit" | "persist";
  readonly defaultBooleanValue: boolean;
  readonly accepts: (value: string) => boolean;
}

function titleize(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/^./, (char) => char.toUpperCase());
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : null;
}

function annotationsOf(schema: Schema.Top): Readonly<Record<string, unknown>> {
  return (
    (Schema.resolveAnnotationsKey(schema) as Readonly<Record<string, unknown>> | undefined) ??
    (Schema.resolveAnnotations(schema) as Readonly<Record<string, unknown>> | undefined) ??
    {}
  );
}

const readOptions = (form: Readonly<Record<string, unknown>>) =>
  (Array.isArray(form["options"]) ? form["options"] : []).flatMap((option) => {
    const record = readRecord(option);
    return record && typeof record["value"] === "string"
      ? [
          {
            value: record["value"],
            label: typeof record["label"] === "string" ? record["label"] : record["value"],
          },
        ]
      : [];
  });

const configString = (config: unknown, key: string) => {
  const value = readRecord(config)?.[key];
  return typeof value === "string" ? value : "";
};

/** The driver schema's fields as apps/web's ProviderSettingsForm derives them, for `config`. */
export function runtimeFields(
  definition: ProviderClientDefinition | undefined,
  config?: unknown,
  resolve: M = mSource,
): ReadonlyArray<AgentsRuntimeField> {
  if (!definition) return [];
  const fields = definition.settingsSchema.fields;
  const isLocalAcp =
    definition.driverKind === "acpRegistry" && configString(config, "source") === "local";
  const schemaOrder = readRecord(
    annotationsOf(definition.settingsSchema)["providerSettingsFormSchema"],
  )?.["order"];
  const order = new Map(
    (Array.isArray(schemaOrder) ? schemaOrder : []).map((key, index) => [String(key), index]),
  );
  return Object.keys(fields)
    .map((key, index) => ({ key, rank: order.get(key) ?? order.size + index }))
    .toSorted((left, right) => left.rank - right.rank)
    .flatMap(({ key }): ReadonlyArray<AgentsRuntimeField> => {
      const field = fields[key]!;
      const annotations = annotationsOf(field);
      const form = readRecord(annotations["providerSettingsForm"]) ?? {};
      if (form["hidden"] === true) return [];
      const visibleWhen = readRecord(form["visibleWhen"]);
      if (visibleWhen && config !== undefined && configString(config, key).length === 0) {
        const controllerKey = String(visibleWhen["field"]);
        const controller = fields[controllerKey];
        const controllerOptions = controller
          ? readOptions(readRecord(annotationsOf(controller)["providerSettingsForm"]) ?? {})
          : [];
        const current = configString(config, controllerKey) || (controllerOptions[0]?.value ?? "");
        const values = Array.isArray(visibleWhen["values"]) ? visibleWhen["values"] : [];
        if (!values.includes(current)) return [];
      }
      if (isLocalAcp && key !== "source" && key !== "commandPath") return [];
      const rawControl = form["control"];
      const control =
        rawControl === "switch" ||
        rawControl === "select" ||
        rawControl === "password" ||
        rawControl === "textarea"
          ? rawControl
          : "text";
      const decode = Schema.decodeUnknownOption(field as Schema.Decoder<unknown>);
      const decodedDefault = decode(undefined);
      return [
        {
          key,
          label:
            isLocalAcp && key === "commandPath"
              ? resolve(msg("Executable"))
              : typeof annotations["title"] === "string"
                ? annotations["title"]
                : titleize(key),
          description:
            isLocalAcp && key === "commandPath"
              ? resolve(msg("Executable name or path on this environment."))
              : typeof annotations["description"] === "string"
                ? annotations["description"]
                : null,
          placeholder: typeof form["placeholder"] === "string" ? form["placeholder"] : null,
          control,
          options: readOptions(form),
          secret: isSecretSetting(field),
          acceptsSecretReference: acceptsSecretReference(field),
          clearWhenEmpty: form["clearWhenEmpty"] === "persist" ? "persist" : "omit",
          defaultBooleanValue: Option.isSome(decodedDefault) && decodedDefault.value === true,
          accepts: (value) => Option.isSome(decode(value)),
        },
      ];
    });
}

/** Local ACP agents take their launch arguments as a list. */
export function showsCommandArguments(
  definition: ProviderClientDefinition | undefined,
  config: unknown,
): boolean {
  return definition?.driverKind === "acpRegistry" && configString(config, "source") === "local";
}

export function commandArguments(config: unknown): ReadonlyArray<string> {
  const value = readRecord(config)?.["commandArgs"];
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

/**
 * Keys for rows of literal values, such as command arguments, so another tab's edit doesn't
 * remount a row mid-typing. A value that gained or lost copies remounts all of them: nothing says
 * which copy went, so a deleted row's unfinished edit must not land on a survivor.
 */
export function valueRowKeys(values: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Map<string, number>();
  return values.map((value) => {
    const occurrence = seen.get(value) ?? 0;
    seen.set(value, occurrence + 1);
    const copies = values.filter((candidate) => candidate === value).length;
    return `${occurrence}/${copies}:${value}`;
  });
}

export function configValue(config: unknown, key: string): unknown {
  return readRecord(config)?.[key];
}

/** Writes one config key, dropping it when cleared, as apps/web's form does. */
export function withConfigValue(
  instance: ProviderInstanceConfig,
  key: string,
  value: string | boolean | SecretReference | ReadonlyArray<string>,
  options: {
    readonly clearWhenEmpty?: "omit" | "persist" | undefined;
    readonly emptyBoolean?: boolean | undefined;
  } = {},
): ProviderInstanceConfig {
  const config: Record<string, unknown> = { ...readRecord(instance.config) };
  const omit = (options.clearWhenEmpty ?? "omit") === "omit";
  if (typeof value === "string") {
    if (omit && value.trim().length === 0) delete config[key];
    else config[key] = value.trim();
  } else if (typeof value === "boolean") {
    if (omit && value === (options.emptyBoolean ?? false)) delete config[key];
    else config[key] = value;
  } else {
    config[key] = value;
  }
  const { config: _previous, ...rest } = instance;
  return Object.keys(config).length > 0 ? { ...rest, config } : rest;
}

export function withDisplayName(
  instance: ProviderInstanceConfig,
  displayName: string,
): ProviderInstanceConfig {
  const { displayName: _previous, ...rest } = instance;
  const trimmed = displayName.trim();
  return trimmed.length > 0 ? { ...rest, displayName: trimmed } : rest;
}

export function withAccentColor(
  instance: ProviderInstanceConfig,
  color: string | undefined,
): ProviderInstanceConfig {
  const { accentColor: _previous, ...rest } = instance;
  const normalized = normalizeProviderAccentColor(color);
  return normalized ? { ...rest, accentColor: normalized } : rest;
}

export type AgentsVariable = ProviderInstanceEnvironmentVariable;

export function withEnvironment(
  instance: ProviderInstanceConfig,
  environment: ReadonlyArray<AgentsVariable>,
): ProviderInstanceConfig {
  const { environment: _previous, ...rest } = instance;
  return environment.length > 0 ? { ...rest, environment } : rest;
}

const isVariableNameSchema = Schema.is(ProviderInstanceEnvironmentVariableName);
export const isVariableName = (name: string) => isVariableNameSchema(name.trim());

/** Variables the Variables editor shows: every one not claimed by a per-driver field. */
export function genericVariables(row: AgentsProviderRow): ReadonlyArray<AgentsVariable> {
  const claimed = new Set((row.definition?.environmentFields ?? []).map((field) => field.name));
  return (row.instance.environment ?? []).filter((variable) => !claimed.has(variable.name));
}

export function withGenericVariables(
  row: AgentsProviderRow,
  variables: ReadonlyArray<AgentsVariable>,
): ProviderInstanceConfig {
  const claimed = new Set((row.definition?.environmentFields ?? []).map((field) => field.name));
  const fieldVariables = (row.instance.environment ?? []).filter((variable) =>
    claimed.has(variable.name),
  );
  return withEnvironment(row.instance, [...fieldVariables, ...variables]);
}

/** Sets or clears one per-driver environment field, sensitive unless the field says otherwise. */
export function withEnvironmentField(
  instance: ProviderInstanceConfig,
  field: { readonly name: string; readonly sensitive?: boolean | undefined },
  value: string | SecretReference | null,
): ProviderInstanceConfig {
  const others = (instance.environment ?? []).filter((variable) => variable.name !== field.name);
  if (value === null || (typeof value === "string" && value.trim().length === 0)) {
    return withEnvironment(instance, others);
  }
  return withEnvironment(instance, [
    ...others,
    {
      name: field.name,
      value: typeof value === "string" ? value.trim() : value,
      sensitive: typeof value === "string" ? (field.sensitive ?? true) : true,
    },
  ]);
}

export interface AgentsManagedLocks {
  readonly configKeys: ReadonlySet<string>;
  readonly environmentNames: ReadonlySet<string>;
  readonly wholeEnvironment: boolean;
  readonly reason: string;
}

export function managedLocks(
  policy: ManagedPolicySummary | null,
  driver: string,
  resolve: M = mSource,
): AgentsManagedLocks | null {
  const paths = policy?.limits?.providers?.lockedInstanceFields?.[ProviderDriverKind.make(driver)];
  if (!policy || paths === undefined || paths.length === 0) return null;
  const under = (prefix: string) =>
    new Set(paths.flatMap((path) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : [])));
  return {
    configKeys: under("config."),
    environmentNames: under("environment."),
    wholeEnvironment: paths.includes("environment"),
    reason: resolve(msg`Managed by ${{ organization: policy.organization }}.`),
  };
}

export function driverAllowed(policy: ManagedPolicySummary | null, driver: string): boolean {
  return isManagedDriverAllowed(policy ?? undefined, ProviderDriverKind.make(driver));
}

export function customModels(row: AgentsProviderRow): ReadonlyArray<CustomModelDefinition> {
  return row.driver === "antigravity"
    ? []
    : readCustomModelEntries(configValue(row.instance.config, "customModels"));
}

export function withCustomModels(
  instance: ProviderInstanceConfig,
  models: ReadonlyArray<CustomModelDefinition>,
): ProviderInstanceConfig {
  return withConfigValue(
    instance,
    "customModels",
    models.map(toCustomModelSetting) as ReadonlyArray<string>,
  );
}

export interface AgentsDisplayModel {
  readonly slug: string;
  readonly name: string;
  readonly isCustom: boolean;
  readonly fastMode?: boolean | undefined;
}

/** Live models plus saved custom ones, in the saved order with unordered models after. */
export function displayModels(
  row: AgentsProviderRow,
  modelOrder: ReadonlyArray<string>,
): ReadonlyArray<AgentsDisplayModel> {
  const live = row.live?.models ?? [];
  const seen = new Set(live.map((model) => model.slug));
  const custom = customModels(row)
    .filter((model) => !seen.has(model.slug))
    .map((model) => ({ slug: model.slug, name: model.name, isCustom: true }));
  const all = [...live, ...custom];
  const rank = new Map(modelOrder.map((slug, index) => [slug, index]));
  return all
    .map((model, index) => ({ model, rank: rank.get(model.slug) ?? modelOrder.length + index }))
    .toSorted((left, right) => left.rank - right.rank)
    .map(({ model }) => model);
}

export function movedModelOrder(
  models: ReadonlyArray<AgentsDisplayModel>,
  slug: string,
  direction: -1 | 1,
): ReadonlyArray<string> {
  const slugs = models.map((model) => model.slug);
  const index = slugs.indexOf(slug);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= slugs.length) return slugs;
  const next = [...slugs];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export const MAX_CUSTOM_MODEL_LENGTH = 256;

export function readCodexSetupMode(config: unknown): "managed" | "existing" {
  return configValue(config, "setupMode") === "managed" ? "managed" : "existing";
}

/** Settings' provider model filter: by name or slug, however an accent was typed or stored. */
export function filterModelEntries<Entry extends { readonly name: string; readonly slug: string }>(
  entries: ReadonlyArray<Entry>,
  filter: string,
): ReadonlyArray<Entry> {
  const needle = filter.trim().normalize("NFC").toLowerCase();
  if (needle.length === 0) return entries;
  return entries.filter(
    (entry) =>
      entry.name.normalize("NFC").toLowerCase().includes(needle) ||
      entry.slug.normalize("NFC").toLowerCase().includes(needle),
  );
}

type CheckedProviders = { readonly providers: ReadonlyArray<{ readonly checkedAt: string }> };

export const lastCheckedAt = (environment: CheckedProviders) =>
  environment.providers.reduce<string | null>(
    (newest, provider) =>
      newest === null || provider.checkedAt > newest ? provider.checkedAt : newest,
    null,
  );

/** apps/web's providerLastCheckedAtAtom: a manual refresh shows while the server stamp stays put. */
export const shownCheckedAt = (
  environment: CheckedProviders,
  manualRefresh: typeof ManualRefreshStamp.Type | null,
) => {
  const serverCheckedAt = lastCheckedAt(environment);
  if (serverCheckedAt === null) return null;
  return manualRefresh !== null &&
    manualRefresh.serverCheckedAt === serverCheckedAt &&
    manualRefresh.refreshedAt > serverCheckedAt
    ? manualRefresh.refreshedAt
    : serverCheckedAt;
};
