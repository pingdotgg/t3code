import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed, isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import { type EnvironmentFormChoice, environmentFormTargets } from "./environmentForm.ts";
import { type EnvironmentWriteOutcome, writeToEnvironments } from "./environmentMatrix.ts";
import { providerClients } from "./providerClients.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";
import {
  describeProviderInstance,
  managedProviderEnableDenial,
} from "./providerInstanceSettings.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import {
  isProviderCheckPending,
  normalizeProviderAccentColor,
} from "./state/providerInstanceDisplay.ts";

const ACP_REGISTRY_DRIVER = "acpRegistry";

/** The providers Add provider offers by name; ACP Registry agents are found by searching. */
export const NEW_PROVIDER_DEFINITIONS: ReadonlyArray<ProviderClientDefinition> =
  providerClients.definitions.filter(({ driverKind }) => driverKind !== ACP_REGISTRY_DRIVER);

/** What the user chose for a provider that isn't added yet. */
export interface NewProviderDraft {
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly accentColor: string;
  /** Null while the ID follows the label. */
  readonly instanceIdOverride: string | null;
  readonly config: Record<string, unknown> | undefined;
  /** Only a local ACP command takes some before it is added. */
  readonly environment?: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined;
}

export const newProviderDraft = (
  definition: Pick<ProviderClientDefinition, "driverKind" | "label">,
): NewProviderDraft => ({
  driver: definition.driverKind,
  label: definition.label,
  accentColor: "",
  instanceIdOverride: null,
  config: undefined,
});

/**
 * The IDs a new instance can't take. Codex and Claude run before anyone configures them, so theirs
 * are taken even when the settings don't name them.
 */
export const takenProviderInstanceIds = (
  ...settings: ReadonlyArray<Pick<ServerSettings, "providerInstances">>
): ReadonlySet<string> =>
  new Set([
    "codex",
    "claudeAgent",
    ...settings.flatMap(({ providerInstances }) => Object.keys(providerInstances ?? {})),
  ]);

/** The ID the user typed, or one that follows the label and isn't taken. */
export function newProviderInstanceId(
  {
    driver,
    label,
    instanceIdOverride,
  }: Pick<NewProviderDraft, "driver" | "label" | "instanceIdOverride">,
  taken: ReadonlySet<string>,
): string {
  if (instanceIdOverride !== null) return instanceIdOverride;
  const fallback = driver === ACP_REGISTRY_DRIVER ? `${driver}_custom` : driver;
  const provider = providerClients.get(driver)?.label;
  return deriveAvailableInstanceId(
    (candidate) =>
      candidate === provider ? fallback : deriveInstanceId(driver, candidate) || fallback,
    label,
    taken,
  );
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export function newProviderInstanceIdProblem(
  id: string,
  taken: ReadonlySet<string>,
  resolve: M = mSource,
): string | null {
  if (id.length === 0) return resolve(msg("Instance ID is required."));
  if (id.length > 64) return resolve(msg("Instance ID must be 64 characters or fewer."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(
      msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
    );
  }
  return taken.has(id) ? resolve(msg`An instance named '${{ id }}' already exists.`) : null;
}

/** The instance a draft adds. Codex added by name uses its own CLI, not ChatGPT's runtime. */
export function newProviderInstance(draft: NewProviderDraft): ProviderInstanceConfig {
  const { driver, environment = [] } = draft;
  const label = draft.label.trim();
  const accentColor = normalizeProviderAccentColor(draft.accentColor);
  const config = driver === "codex" ? { ...draft.config, setupMode: "existing" } : draft.config;
  return {
    driver,
    enabled: true,
    ...(label.length > 0 ? { displayName: label } : {}),
    ...(accentColor ? { accentColor } : {}),
    ...(config !== undefined && Object.keys(config).length > 0 ? { config } : {}),
    ...(environment.length > 0 ? { environment } : {}),
  };
}

type ReadyEnvironment = ProvidersEnvironment & {
  readonly config: NonNullable<ProvidersEnvironment["config"]>;
};

const isReady = (environment: ProvidersEnvironment): environment is ReadyEnvironment =>
  environment.config !== null;

/** The connected environments where this session can add a provider, whichever it is. */
export const newProviderEnvironments = (
  environments: ReadonlyArray<ProvidersEnvironment>,
  projectSelected: boolean,
): ReadonlyArray<ProvidersEnvironment> =>
  // It is an environment setting, so never for a project.
  projectSelected
    ? []
    : environments.filter((environment) => isReady(environment) && environment.canManage);

/** The providers at least one of the environments allows, web's featured ones apart. */
export function newProviderOptions(environments: ReadonlyArray<ProvidersEnvironment>) {
  const allowed = NEW_PROVIDER_DEFINITIONS.filter(({ driverKind }) =>
    environments.some(
      ({ config }) => config !== null && isManagedDriverAllowed(config.managedPolicy, driverKind),
    ),
  );
  return {
    featured: allowed.filter(({ featured }) => featured !== false),
    more: allowed.filter(({ featured }) => featured === false),
  };
}

/** Why a provider can't be added on a connected environment, or null when it can. */
function newProviderLock(environment: ProvidersEnvironment, driver: ProviderDriverKind) {
  if (!environment.canManage) {
    return msg("This session can view providers but can't change their settings.");
  }
  return managedProviderEnableDenial(environment.config?.managedPolicy, driver) ?? null;
}

/**
 * Whether the provider's own program is on an environment, as far as an instance there that uses
 * the usual one has checked. Null when nothing has: one that is off reports "not installed" unasked.
 */
export function providerProgramFound(
  { providers, config }: Pick<ProvidersEnvironment, "providers" | "config">,
  driver: ProviderDriverKind,
): boolean | null {
  const checked = providers.filter(
    (provider: ServerProvider) =>
      provider.driver === driver &&
      provider.enabled &&
      provider.status !== "disabled" &&
      isProviderAvailable(provider) &&
      !isProviderCheckPending(provider) &&
      !hasOwnProgram(config?.settings.providerInstances[provider.instanceId]?.config),
  );
  return checked.length === 0 ? null : checked.some(({ installed }) => installed);
}

const hasOwnProgram = (config: unknown): boolean =>
  typeof config === "object" &&
  config !== null &&
  "binaryPath" in config &&
  typeof config.binaryPath === "string" &&
  config.binaryPath.trim().length > 0;

/** An instance as it was sent, to tell later whether it arrived. */
export interface SentProvider {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}

export type NewProviderChoice = EnvironmentFormChoice<ProvidersEnvironment, SentProvider>;

export const sameSentProvider = (left: SentProvider, right: SentProvider) =>
  left.instanceId === right.instanceId &&
  JSON.stringify(left.instance) === JSON.stringify(right.instance);

/**
 * The environments Add provider lists, and the ones its next save goes to. One whose reply was lost
 * counts as saved once it reports the instance: its ID was free when it was sent.
 */
export function newProviderTargets(
  environments: ReadonlyArray<ProvidersEnvironment>,
  driver: ProviderDriverKind,
  choice: NewProviderChoice,
) {
  const { attempt } = choice;
  return environmentFormTargets({
    environments,
    choice,
    landed: (attempt?.outcome.failed ?? []).flatMap(({ environment: { environmentId } }) => {
      const now = environments.find((entry) => entry.environmentId === environmentId);
      const { instanceId, instance } = attempt!.draft;
      const added = now?.config?.settings.providerInstances[instanceId];
      return added?.driver === instance.driver && added.displayName === instance.displayName
        ? [environmentId]
        : [];
    }),
    ready: isReady,
    lock: (environment) => newProviderLock(environment, driver),
    lists: () => true,
  });
}

/** Adds the instance to each environment with a write of its own. */
export function addProviderTo(
  environments: ReadonlyArray<ProvidersEnvironment>,
  { instanceId, instance }: SentProvider,
  /** The environment's settings now, not when the form last rendered. */
  currentInstances: (
    environmentId: EnvironmentId,
  ) => ServerSettings["providerInstances"] | undefined,
  create: (
    environmentId: EnvironmentId,
    mutation: ProviderInstanceMutation,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> {
  return writeToEnvironments(environments, async ({ environmentId, config }) => {
    const policy = config?.managedPolicy;
    if (policy && isManagedSettingPath(policy, `providerInstances.${instanceId}`)) {
      return { refused: msg`Managed by ${{ organization: policy.organization }}.` };
    }
    if (currentInstances(environmentId)?.[instanceId] !== undefined) {
      return { refused: msg`An instance named '${{ id: instanceId }}' already exists.` };
    }
    return create(environmentId, { operation: "create", instanceId, instance });
  });
}

/** Where the provider is known to be missing, and where nothing has looked yet. */
export function missingProviderPrograms(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: Pick<NewProviderDraft, "driver" | "config">,
) {
  if (hasOwnProgram(draft.config)) return { missing: [], unchecked: false };
  const found = environments.map((environment) => ({
    environment,
    found: providerProgramFound(environment, draft.driver),
  }));
  return {
    missing: found.flatMap((entry) => (entry.found === false ? [entry.environment] : [])),
    unchecked: found.some((entry) => entry.found === null),
  };
}

/** Says a chosen environment lacks the provider's program before it is added there. */
export function missingProviderProgramsNote(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: Pick<NewProviderDraft, "driver" | "config">,
): string | Msg | null {
  const provider = providerClients.get(draft.driver)?.label ?? String(draft.driver);
  const { missing, unchecked } = missingProviderPrograms(environments, draft);
  if (missing.length > 0) {
    return environments.length === 1
      ? msg`${{ provider }} isn't installed. You can add it now, and it works once it is.`
      : msg`${{ provider }} isn't installed on ${{
          environments: missing.map(({ label }) => label).join(", "),
        }}. You can add it now, and it works there once it is.`;
  }
  return unchecked
    ? msg`T3 Code checks whether ${{ provider }} is installed once you add it.`
    : null;
}

/**
 * Describes a draft as if it were added, for the forms of an instance's own page. A field pinned on
 * any of the environments is locked: they all get the same instance.
 */
export function describeNewProvider(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: NewProviderDraft,
  resolve: M = mSource,
) {
  const descriptions = environments.filter(isReady).map(({ config, providers }) =>
    describeProviderInstance(
      {
        config,
        providers,
        projectIds: null,
        row: {
          instanceId: ProviderInstanceId.make("new"),
          explicitInstance: newProviderInstance(draft),
          driver: draft.driver,
          isDefault: false,
        },
      },
      resolve,
    ),
  );
  const [first] = descriptions;
  if (first === undefined) return undefined;
  const locks = descriptions.flatMap((description) => description.locks ?? []);
  return locks.length === 0
    ? first
    : {
        ...first,
        locks: {
          ...locks[0]!,
          configKeys: new Set(locks.flatMap(({ configKeys }) => [...configKeys])),
        },
      };
}

/** Whether an environment already has a signed-in account of a provider that discourages several. */
export const hasSignedInAccount = (
  environments: ReadonlyArray<Pick<ProvidersEnvironment, "providers">>,
  driver: ProviderDriverKind,
): boolean =>
  (driver === "codex" || driver === "claudeAgent") &&
  environments.some(({ providers }) =>
    providers.some(
      (provider) => provider.driver === driver && provider.auth.status === "authenticated",
    ),
  );
