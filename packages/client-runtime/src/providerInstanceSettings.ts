import {
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  defaultInstanceIdForDriver,
  disallowedProviderMessage,
  type EnvironmentId,
  isManagedDriverAllowed,
  isManagedSettingPath,
  type ManagedPolicySummary,
  type ProjectId,
  type ProjectSettingsOverrides,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  requiredScopesForServerSettingsPatch,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  sessionGrantsScope,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SessionGrantInput,
} from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  connectionErrorText,
  connectionStatusTitle,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
} from "./connection/index.ts";
import { thrownErrorMessage } from "./errors/index.ts";
import { providerClients } from "./providerClients.ts";
import { providerEnvironmentWithoutNames } from "./providerEnvironmentVariables.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";
import { deriveProviderSettingsFields } from "./providerSettingsForm.ts";
import { getProviderInstanceSummary, getProviderVersionLabel } from "./providerStatus.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";
import { normalizeProviderAccentColor } from "./state/providerInstanceDisplay.ts";

export function isProviderSettingsEnvironmentAvailable(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
}): boolean {
  return input.connectionPhase === "connected" && input.hasServerConfig;
}

export type ProviderEnvironmentAccess =
  | { readonly kind: "editable" }
  | { readonly kind: "loading"; readonly reason: "config" | "permissions" }
  | { readonly kind: "read-only" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "error" };

export type ProviderOperateAccess = "granted" | "denied" | "pending";

export function resolveRemoteOperateAccess(input: {
  readonly session: SessionGrantInput | null;
  readonly isPending: boolean;
  readonly hasError: boolean;
}): ProviderOperateAccess {
  if (input.hasError) return "denied";
  if (input.session === null) return input.isPending ? "pending" : "denied";
  return sessionGrantsScope(input.session, AuthProvidersManageScope) ? "granted" : "denied";
}

/** Older servers save an instance without the fields their schema lacks. */
function providerInstanceFieldsDropped(
  sent: ProviderInstanceConfig,
  saved: ProviderInstanceConfig | undefined,
): boolean {
  if (saved === undefined) return false;
  return Object.entries(sent).some(
    ([key, value]) =>
      key !== "config" &&
      value !== undefined &&
      saved[key as keyof ProviderInstanceConfig] === undefined,
  );
}

/** Sends providerInstances even when empty; omission preserves the stored map for older clients. */
export function buildProviderInstanceOverridePatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: readonly ProjectId[],
  instanceId: ProviderInstanceId,
  value: boolean | undefined,
): Record<ProjectId, ProjectSettingsOverrides | null> {
  const patch: Record<ProjectId, ProjectSettingsOverrides | null> = {};
  for (const projectId of projectIds) {
    const current = settings.projectSettingsOverrides[projectId];
    const instances = { ...current?.providerInstances };
    const instance = { ...instances[instanceId] };
    if (value === undefined) delete instance.enabled;
    else instance.enabled = value;
    if (Object.keys(instance).length > 0) instances[instanceId] = instance;
    else delete instances[instanceId];

    const { providerInstances: _omit, ...rest } = current ?? {};
    const nextEntry: ProjectSettingsOverrides = { ...rest, providerInstances: instances };
    patch[projectId] =
      Object.keys(rest).length === 0 && Object.keys(instances).length === 0 ? null : nextEntry;
  }
  return patch;
}

export function classifyProviderEnvironmentAccess(input: {
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly hasServerConfig: boolean;
  readonly operateAccess: ProviderOperateAccess;
}): ProviderEnvironmentAccess {
  if (input.connectionPhase === "error") {
    return { kind: "error" };
  }
  if (input.connectionPhase !== "connected") {
    return { kind: "unavailable" };
  }
  if (!input.hasServerConfig) {
    return { kind: "loading", reason: "config" };
  }
  if (input.operateAccess === "pending") {
    return { kind: "loading", reason: "permissions" };
  }
  if (input.operateAccess === "denied") {
    return { kind: "read-only" };
  }
  return { kind: "editable" };
}

export function providerEnvironmentUnavailableText(
  access: Exclude<ProviderEnvironmentAccess, { kind: "editable" | "read-only" }>,
  environment: { readonly label: string; readonly connection: EnvironmentConnectionPresentation },
  resolve: MFunctionType = mFallback,
): { readonly title: string; readonly description: string; readonly error: string | null } {
  if (access.kind === "loading") {
    return {
      title: resolve(msg("Loading provider settings")),
      description:
        access.reason === "permissions"
          ? resolve(msg("Checking what this session is allowed to change."))
          : resolve(
              msg("Waiting for {environment}''s configuration.", {
                environment: environment.label,
              }),
            ),
      error: null,
    };
  }
  return {
    title:
      access.kind === "error"
        ? resolve(msg("Could not connect to this device"))
        : resolve(msg("Provider settings are unavailable")),
    description: connectionStatusTitle(environment.connection, resolve),
    error: connectionErrorText(environment.connection, resolve),
  };
}

export interface ManagedInstanceLocks {
  /** Keys inside the instance's `config` users cannot change. */
  readonly configKeys: ReadonlySet<string>;
  /** Environment variables users cannot edit, rename, or remove. */
  readonly environmentNames: ReadonlySet<string>;
  /** Under a runtime-mode ceiling every variable is the administrator's, not only named ones. */
  readonly wholeEnvironment: boolean;
  readonly reason: string;
}

/** What the policy pins on instances of `driver`, or undefined when nothing is. */
export function managedInstanceLocks(
  policy: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
  resolve: MFunctionType = mFallback,
): ManagedInstanceLocks | undefined {
  const paths = policy?.limits?.providers?.lockedInstanceFields?.[driver];
  if (policy === undefined || paths === undefined || paths.length === 0) return undefined;
  const fieldsUnder = (prefix: string) =>
    new Set(paths.flatMap((path) => (path.startsWith(prefix) ? [path.slice(prefix.length)] : [])));
  return {
    configKeys: fieldsUnder("config."),
    environmentNames: fieldsUnder("environment."),
    wholeEnvironment: paths.includes("environment"),
    reason: resolve(msg("Managed by {organization}.", { organization: policy.organization })),
  };
}

/** Why the policy refuses turning `driver` on; turning it off stays the user's call. */
export function managedProviderEnableDenial(
  policy: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
): string | undefined {
  return isManagedDriverAllowed(policy, driver)
    ? undefined
    : disallowedProviderMessage(
        policy?.organization,
        providerClients.get(driver)?.label ?? String(driver),
      );
}

export interface ProviderInstanceEnablement {
  /** What the switch shows: whether every checkout has it on, or the device's value. */
  readonly enabled: boolean;
  /** The project's checkouts disagree. */
  readonly mixed: boolean;
  readonly deviceEnabled: boolean;
  readonly projectScoped: boolean;
  /** At least one checkout has its own choice, so there is one to reset. */
  readonly overridden: boolean;
  /** Why the selected project cannot have its own choice here. Never fall back to the device's. */
  readonly projectDenial: "no-checkout" | "unsupported" | undefined;
}

/**
 * The selected project's checkouts on an environment, or null without a selected project. A
 * selected project with none here, or no longer known, gives an empty list.
 */
export function selectedProjectIds(
  groups: ReadonlyArray<{
    readonly key: string;
    readonly members: ReadonlyArray<{
      readonly project: { readonly id: ProjectId; readonly environmentId: EnvironmentId };
    }>;
  }>,
  selectedProjectKey: string | null,
  environmentId: EnvironmentId,
): ReadonlyArray<ProjectId> | null {
  if (selectedProjectKey === null) return null;
  return (groups.find((group) => group.key === selectedProjectKey)?.members ?? [])
    .filter(({ project }) => project.environmentId === environmentId)
    .map(({ project }) => project.id);
}

/** Null `projectIds` is the device scope. */
export function resolveProviderInstanceEnablement(
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  row: ProviderInstanceRow,
  projectIds: ReadonlyArray<ProjectId> | null,
  supportsProjectOverrides: boolean,
): ProviderInstanceEnablement {
  const deviceEnabled = resolveProviderInstanceEnabled(
    row.explicitInstance ?? { driver: row.driver },
  );
  const device = { enabled: deviceEnabled, mixed: false, deviceEnabled, overridden: false };
  if (projectIds === null) return { ...device, projectScoped: false, projectDenial: undefined };
  if (projectIds.length === 0 || !supportsProjectOverrides) {
    return {
      ...device,
      projectScoped: true,
      projectDenial: projectIds.length === 0 ? "no-checkout" : "unsupported",
    };
  }
  const values = projectIds.map((id) =>
    resolveProjectProviderInstanceEnabled(settings, id, row.instanceId),
  );
  const enabled = values.every(Boolean);
  return {
    enabled,
    mixed: !enabled && values.some(Boolean),
    deviceEnabled,
    projectScoped: true,
    overridden: projectIds.some(
      (id) =>
        settings.projectSettingsOverrides[id]?.providerInstances?.[row.instanceId]?.enabled !==
        undefined,
    ),
    projectDenial: undefined,
  };
}

/**
 * Whether the session may write this override. It is a plain setting, but the write resends each
 * project's whole entry, which takes more when that holds scripts or the project's own MCP servers.
 */
export function canWriteProviderOverride(
  session: SessionGrantInput | null,
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectIds: ReadonlyArray<ProjectId>,
  instanceId: ProviderInstanceId,
): boolean {
  return (
    session !== null &&
    requiredScopesForServerSettingsPatch({
      projectSettingsOverrides: buildProviderInstanceOverridePatch(
        settings,
        projectIds,
        instanceId,
        undefined,
      ),
    }).every((scope) => sessionGrantsScope(session, scope))
  );
}

/** Whether the app can sign this provider in or out. */
export const canManageProviderAccount = (
  provider: Pick<ServerProvider, "driver" | "installed" | "setup">,
): boolean =>
  provider.setup?.canAuthenticate === true ||
  (provider.driver === ACP_REGISTRY_DRIVER && provider.installed);

export const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const ALWAYS_LISTED_DRIVERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);

export interface ProviderInstanceRow {
  readonly instanceId: ProviderInstanceId;
  /** Undefined for a default slot the user never configured. */
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly driver: ProviderDriverKind;
  /** A default slot resets instead of being deleted. */
  readonly isDefault: boolean;
}

/** Every instance Settings → Providers lists for an environment; `targetInstanceId` always shows. */
export function deriveProviderInstanceRows(
  settings: Pick<ServerSettings, "providerInstances">,
  serverProviders: ReadonlyArray<Pick<ServerProvider, "instanceId">>,
  targetInstanceId?: ProviderInstanceId,
): ReadonlyArray<ProviderInstanceRow> {
  const byDriver = new Map<ProviderDriverKind, ProviderInstanceRow[]>();
  for (const [id, instance] of Object.entries(settings.providerInstances ?? {})) {
    const list = byDriver.get(instance.driver) ?? [];
    list.push({
      instanceId: id as ProviderInstanceId,
      explicitInstance: instance,
      driver: instance.driver,
      isDefault: false,
    });
    byDriver.set(instance.driver, list);
  }

  const rows: ProviderInstanceRow[] = [];
  for (const definition of providerClients.definitions) {
    const driver = definition.driverKind;
    const defaultInstanceId = defaultInstanceIdForDriver(driver);
    if (
      driver === CURSOR_DRIVER &&
      !serverProviders.some((provider) => provider.instanceId === defaultInstanceId)
    ) {
      continue;
    }
    const explicitInstance = settings.providerInstances?.[defaultInstanceId];
    // An instance of another driver can own this id; it is listed under its own driver.
    const slotTakenByOtherDriver =
      explicitInstance !== undefined && explicitInstance.driver !== driver;
    const hasDefaultSlot =
      definition.hasDefaultInstance !== false || explicitInstance !== undefined;
    if (
      hasDefaultSlot &&
      !slotTakenByOtherDriver &&
      (ALWAYS_LISTED_DRIVERS.has(driver) ||
        explicitInstance !== undefined ||
        resolveProviderInstanceEnabled({ driver }) ||
        defaultInstanceId === targetInstanceId)
    ) {
      rows.push({ instanceId: defaultInstanceId, explicitInstance, driver, isDefault: true });
    }
    rows.push(
      ...(byDriver.get(driver) ?? []).filter((row) => row.instanceId !== defaultInstanceId),
    );
    byDriver.delete(driver);
  }
  // Drivers this build does not know keep their rows, so a fork's instances stay reachable.
  return [...rows, ...[...byDriver.values()].flat()];
}

function providerInstanceName(instance: ProviderInstanceConfig): string {
  return (
    instance.displayName?.trim() ||
    providerClients.get(instance.driver)?.label ||
    String(instance.driver)
  );
}

export function readProviderConfigText(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readCodexSetupMode(config: unknown): "managed" | "existing" {
  return readProviderConfigText(config, "setupMode") === "managed" ? "managed" : "existing";
}

export const withCodexSetupMode = (
  instance: ProviderInstanceConfig,
  setupMode: "managed" | "existing",
): ProviderInstanceConfig => ({
  ...instance,
  enabled: true,
  config: {
    ...(instance.config !== null && typeof instance.config === "object" ? instance.config : {}),
    enabled: true,
    setupMode,
  },
});

/** Older settings can also keep `enabled: false` inside `config`, which would still turn it off. */
export function withProviderEnabled(
  instance: ProviderInstanceConfig,
  enabled: boolean,
): ProviderInstanceConfig {
  const { config } = instance;
  const configOff =
    typeof config === "object" &&
    config !== null &&
    "enabled" in config &&
    config.enabled === false;
  return {
    ...instance,
    enabled,
    ...(enabled && configOff ? { config: { ...config, enabled: true } } : {}),
  };
}

export function withProviderDisplayName(
  instance: ProviderInstanceConfig,
  value: string,
): ProviderInstanceConfig {
  const { displayName: _omit, ...rest } = instance;
  const displayName = value.trim();
  return displayName.length > 0 ? { ...rest, displayName } : rest;
}

export function withProviderAccentColor(
  instance: ProviderInstanceConfig,
  value: string,
): ProviderInstanceConfig {
  const { accentColor: _omit, ...rest } = instance;
  const accentColor = normalizeProviderAccentColor(value);
  return accentColor ? { ...rest, accentColor } : rest;
}

export function withProviderConfig(
  instance: ProviderInstanceConfig,
  config: Record<string, unknown> | undefined,
): ProviderInstanceConfig {
  const { config: _omit, ...rest } = instance;
  return config !== undefined ? { ...rest, config } : rest;
}

export function withProviderEnvironment(
  instance: ProviderInstanceConfig,
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ProviderInstanceConfig {
  const { environment: _omit, ...rest } = instance;
  const named = environment.filter((variable) => variable.name.trim().length > 0);
  return named.length > 0 ? { ...rest, environment: named } : rest;
}

/**
 * Replaces the variables that have no field of their own. One named like a field takes its place,
 * so a name is never saved twice: the last would win while the field shows the first.
 */
export function withGenericProviderEnvironment(
  instance: ProviderInstanceConfig,
  fieldNames: ReadonlySet<string>,
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>,
): ProviderInstanceConfig {
  const names = new Set(environment.map((variable) => variable.name));
  return withProviderEnvironment(instance, [
    ...(instance.environment ?? []).filter(
      (variable) => fieldNames.has(variable.name) && !names.has(variable.name),
    ),
    ...environment,
  ]);
}

export interface ClaudeAccountDraft {
  readonly name: string;
  readonly configDir: string;
}

/** Adds an account as its own Claude instance on a config folder that is already signed in. */
export function planClaudeAccount(
  input: {
    readonly providerInstances: ServerSettings["providerInstances"];
    readonly policy: ManagedPolicySummary | undefined;
    readonly draft: ClaudeAccountDraft;
  },
  resolve: MFunctionType = mFallback,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const displayName = input.draft.name.trim();
  const homePath = input.draft.configDir.trim();
  if (displayName.length === 0) return { error: resolve(msg("Enter a name for this account.")) };
  if (homePath.length === 0) {
    return {
      error: resolve(
        msg("Enter the {provider} config folder this account is signed in with.", {
          provider: "Claude",
        }),
      ),
    };
  }
  const instanceId = ProviderInstanceId.make(
    deriveAvailableInstanceId(
      (label) => deriveInstanceId(CLAUDE_DRIVER, label) || CLAUDE_DRIVER,
      displayName,
      new Set([defaultInstanceIdForDriver(CLAUDE_DRIVER), ...Object.keys(input.providerInstances)]),
    ),
  );
  if (input.policy && isManagedSettingPath(input.policy, `providerInstances.${instanceId}`)) {
    return {
      error: resolve(
        msg("Managed by {organization}.", { organization: input.policy.organization }),
      ),
    };
  }
  return {
    mutation: {
      operation: "create",
      instanceId,
      instance: { driver: CLAUDE_DRIVER, enabled: true, displayName, config: { homePath } },
    },
  };
}

/** The enabled, available provider that writes text such as titles: the chosen one, else the first. */
export function resolveTextGenerationProvider(
  instanceId: ProviderInstanceId,
  providers: ReadonlyArray<ServerProvider>,
): ServerProvider | undefined {
  const usable = providers.filter(
    (provider) =>
      provider.supportsTextGeneration !== false &&
      provider.enabled &&
      provider.availability !== "unavailable",
  );
  return usable.find((provider) => provider.instanceId === instanceId) ?? usable[0];
}

type ProviderInstanceUpsert = Extract<ProviderInstanceMutation, { readonly operation: "upsert" }>;

/** The write that saves `next`. Turning off the text generation provider also resets that choice. */
export function planProviderInstanceUpdate(input: {
  readonly settings: Pick<ServerSettings, "textGenerationModelSelection">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly instanceId: ProviderInstanceId;
  readonly previous: ProviderInstanceConfig;
  readonly next: ProviderInstanceConfig;
  readonly canWriteSettings: boolean;
}): {
  readonly patch: ServerSettingsPatch;
  readonly providerInstanceMutation: ProviderInstanceUpsert;
} {
  const { settings, providers, instanceId, previous, next } = input;
  const resetsTextGeneration =
    input.canWriteSettings &&
    next.enabled === false &&
    resolveProviderInstanceEnabled(previous) &&
    resolveTextGenerationProvider(settings.textGenerationModelSelection.instanceId, providers)
      ?.instanceId === instanceId;
  return {
    patch: resetsTextGeneration
      ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
      : {},
    providerInstanceMutation: { operation: "upsert", instanceId, instance: next },
  };
}

export type ProviderInstanceSave =
  /** `instance` is the server's redacted copy, safe to keep until the config stream catches up. */
  | { readonly saved: true; readonly instance: ProviderInstanceConfig | undefined }
  /** `error` is null when the save was interrupted, which needs no message. */
  | { readonly saved: false; readonly error: string | null };

export function settleProviderInstanceSave(
  result: AtomCommandResult<Pick<ServerSettings, "providerInstances">, unknown>,
  sent: ProviderInstanceUpsert,
  resolve: MFunctionType = mFallback,
): ProviderInstanceSave {
  if (result._tag === "Failure") {
    return { saved: false, error: providerInstanceFailureText(result, resolve) };
  }
  const instance = result.value.providerInstances?.[sent.instanceId];
  return providerInstanceFieldsDropped(sent.instance, instance)
    ? {
        saved: false,
        error: resolve(
          msg("This environment does not support this setting. Update AgentVela on it."),
        ),
      }
    : { saved: true, instance };
}

export function providerInstanceFailureText(
  result: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
  resolve: MFunctionType = mFallback,
): string | null {
  if (isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error
    ? (thrownErrorMessage(error, resolve) ?? error.message)
    : resolve(msg("The settings update failed."));
}

/** What confirming a delete, or a default instance's reset, asks. */
export function providerInstanceRemovalPrompt(
  { explicitInstance, driver, isDefault }: ProviderInstanceRow,
  resolve: MFunctionType = mFallback,
): { readonly question: string; readonly consequence: string } {
  const instance = explicitInstance ?? { driver };
  const provider = providerInstanceName(instance);
  const removed = msg("Its saved settings, including any custom binary path, will be removed.");
  const turnsOff =
    isDefault &&
    resolveProviderInstanceEnabled(instance) &&
    !resolveProviderInstanceEnabled({ driver });
  const question = isDefault
    ? msg("Reset the {provider} provider to its defaults?", { provider })
    : msg("Remove the {provider} provider instance?", { provider });
  // The server deletes an Antigravity instance's sign-in and profile files with it.
  if (driver === ANTIGRAVITY_DRIVER) {
    const files = turnsOff
      ? msg(
          "It will also be turned off. Its saved sign-in and local Antigravity profile files will be removed. Thread history is kept.",
        )
      : msg(
          "Its saved sign-in and local Antigravity profile files will also be removed. Thread history is kept.",
        );
    return {
      question: resolve(question),
      consequence: `${resolve(removed)} ${resolve(files)}`,
    };
  }
  return {
    question: resolve(question),
    consequence: resolve(
      turnsOff
        ? msg(
            "Its saved settings, including any custom binary path, will be removed. It will also be turned off.",
          )
        : removed,
    ),
  };
}

/** The registry agent whose managed files a deleted instance may leave behind. */
export function removedInstanceManagedAgent(instance: ProviderInstanceConfig): string | null {
  if (
    instance.driver !== ACP_REGISTRY_DRIVER ||
    readProviderConfigText(instance.config, "source") === "local"
  ) {
    return null;
  }
  return readProviderConfigText(instance.config, "agentId");
}

/** Everything an instance's settings page shows, from the environment's config. */
export function describeProviderInstance(
  input: {
    readonly config: Pick<ServerConfig, "environment" | "managedPolicy" | "settings">;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly row: ProviderInstanceRow;
    /** From `selectedProjectIds`. */
    readonly projectIds: ReadonlyArray<ProjectId> | null;
  },
  resolve: MFunctionType = mFallback,
) {
  const { config, providers, row, projectIds } = input;
  const { managedPolicy, settings } = config;
  const { instanceId, driver } = row;
  const instance = row.explicitInstance ?? { driver };
  const definition = providerClients.get(driver);
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const enablement = resolveProviderInstanceEnablement(
    settings,
    row,
    projectIds,
    config.environment.capabilities.projectProviderInstanceOverrides === true,
  );
  const environmentFields = definition?.environmentFields ?? [];
  const environmentFieldNames = new Set(environmentFields.map((field) => field.name));
  return {
    row,
    instance,
    name: providerInstanceName(instance),
    /** Undefined for a driver this build does not know: its configuration is only preserved. */
    definition,
    provider,
    enablement,
    /** Explains the switch when the project's choice needs it. */
    enablementNote:
      enablement.projectDenial === "no-checkout"
        ? resolve(
            msg("The selected project has no checkout on {environment}.", {
              environment: config.environment.label,
            }),
          )
        : enablement.projectDenial === "unsupported"
          ? resolve(msg("This environment does not support this setting. Update AgentVela on it."))
          : enablement.mixed
            ? resolve(msg("On in some of this project's checkouts, off in others."))
            : enablement.overridden
              ? resolve(msg("Overridden for this project"))
              : undefined,
    summary: getProviderInstanceSummary(provider, enablement.enabled || enablement.mixed, resolve),
    versionLabel: getProviderVersionLabel(provider?.version),
    enableDenial: managedProviderEnableDenial(managedPolicy, driver),
    locks: managedInstanceLocks(managedPolicy, driver, resolve),
    /** Set when the policy pins this very instance, so it can be neither deleted nor reset. */
    removalDenial:
      managedPolicy !== undefined &&
      isManagedSettingPath(managedPolicy, `providerInstances.${instanceId}`)
        ? resolve(msg("Managed by {organization}.", { organization: managedPolicy.organization }))
        : undefined,
    /** A managed Codex runtime takes its path and home from AgentVela, so it has no fields. */
    configFields:
      definition === undefined ||
      (driver === "codex" && readCodexSetupMode(instance.config) === "managed")
        ? []
        : deriveProviderSettingsFields(definition, instance.config ?? {}, resolve),
    hasCommandArguments:
      driver === ACP_REGISTRY_DRIVER &&
      readProviderConfigText(instance.config, "source") === "local",
    environmentFields,
    /** Variables without a dedicated field above. */
    environment: providerEnvironmentWithoutNames(instance.environment, environmentFieldNames),
    environmentFieldNames,
    withEnvironment: (environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>) =>
      withGenericProviderEnvironment(instance, environmentFieldNames, environment),
  };
}

export type ProviderInstanceDescription = ReturnType<typeof describeProviderInstance>;
