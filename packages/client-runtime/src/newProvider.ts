import type { AcpRegistrySearchAgent } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { containsSecretReference } from "@t3tools/contracts/settingsSecretValue";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import {
  acpAgentToPrepare,
  acpRegistryAgentConfig,
  isConfiguredAcpRegistryAgent,
} from "./acpAgents.ts";
import {
  type EnvironmentFormChoice,
  environmentFormChoice,
  environmentFormTargets,
  type FormEnvironment,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import { type EnvironmentWriteOutcome, writeToEnvironments } from "./environmentMatrix.ts";
import type { ArgumentRow } from "./argumentRows.ts";
import { providerClients } from "./providerClients.ts";
import {
  applyProviderDraft,
  EMPTY_PROVIDER_DRAFT,
  hasProviderDraft,
  providerDraftProblems,
  type ProviderInstanceDraft,
  type ProviderTextId,
  withProviderDraftArguments,
  withProviderDraftText,
} from "./providerInstanceDraft.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";
import {
  canManageProviderAccount,
  describeProviderInstance,
  managedInstanceLocks,
  managedProviderEnableDenial,
  readProviderConfigText,
  type ProviderInstanceDescription,
  withProviderConfig,
} from "./providerInstanceSettings.ts";
import {
  providerSecretDraft,
  type ProviderSecretSetting,
  providerSecretSettings,
  type ProviderVariableForm,
  providerVariableForm,
  settleProviderSecret,
  settleProviderVariable,
} from "./providerSecretForms.ts";
import { deriveProviderSettingsFields } from "./providerSettingsForm.ts";
import { getProviderSummary } from "./providerStatus.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import {
  isBlankSecretDraft,
  type SecretSettingDraft,
  settingSecretSources,
} from "./secretRequest.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import {
  isProviderCheckPending,
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "./state/providerInstanceDisplay.ts";

const ACP_REGISTRY_DRIVER = "acpRegistry";
const CODEX_DRIVER = ProviderDriverKind.make("codex");

/** What Add provider lists on mobile. */
export interface NewProviderOption extends Pick<
  ProviderClientDefinition,
  "driverKind" | "badgeLabel"
> {
  readonly key: string;
  readonly label: string | Msg;
  /** An agent is searched for before the details. */
  readonly searches?: true;
  readonly note?: Msg | string;
}

const CHATGPT_KEY = "chatgpt";

/** Codex on a ChatGPT account, with a runtime T3 Code installs and signs in itself. */
const CHATGPT_OPTION: NewProviderOption = {
  key: CHATGPT_KEY,
  driverKind: CODEX_DRIVER,
  label: "ChatGPT",
  note: msg("Codex with your ChatGPT subscription"),
};

/** The providers Add provider offers by name; ACP Registry agents are found by searching. */
export const NEW_PROVIDER_DEFINITIONS: ReadonlyArray<ProviderClientDefinition> =
  providerClients.definitions.filter(({ driverKind }) => driverKind !== ACP_REGISTRY_DRIVER);

const ACP_AGENT_KEY = "acp";
const ACP_MANUAL_KEY = "acp-manual";

const ACP_OPTIONS: ReadonlyArray<NewProviderOption> = [
  {
    key: ACP_AGENT_KEY,
    driverKind: ProviderDriverKind.make(ACP_REGISTRY_DRIVER),
    label: msg("ACP Registry"),
    searches: true,
    note: msg("Search agents that speak the Agent Client Protocol"),
  },
  {
    key: ACP_MANUAL_KEY,
    driverKind: ProviderDriverKind.make(ACP_REGISTRY_DRIVER),
    label: msg("Enter manually"),
    note: msg("A registry ID, or a command on the environment"),
  },
];

/** What the user chose for a provider that isn't added yet. */
export interface NewProviderDraft {
  /** The registry agent that was picked, for the ACP Registry option. */
  readonly agent?: AcpRegistrySearchAgent;
  /** The ID of a new ChatGPT account, which has a name and no other details. */
  readonly chatGptId?: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly accentColor: string;
  /** Null while the ID follows the label. */
  readonly instanceIdOverride: string | null;
  readonly config: Record<string, unknown> | undefined;
  /** Only a local ACP command takes some before it is added. */
  readonly environment?: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined;
}

const newProviderDraft = (
  option: NewProviderOption,
  uuid: () => string,
  resolve: M,
): NewProviderDraft => ({
  ...(option.key === CHATGPT_KEY ? { chatGptId: newChatGptAccountId(uuid()) } : {}),
  driver: option.driverKind,
  label:
    option.key === CHATGPT_KEY
      ? resolve(msg({ context: "default name for a ChatGPT account" })`Personal`)
      : option.driverKind === ACP_REGISTRY_DRIVER
        ? ""
        : resolve(option.label),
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

/** A free name to start from: the provider's own, or "Claude 2" when that account is taken. */
export function defaultNewProviderName(
  driver: ProviderDriverKind,
  taken: ReadonlySet<string>,
): string {
  const label = providerName(driver);
  const id = newProviderInstanceId({ driver, label, instanceIdOverride: null }, taken);
  return `${label}${id.slice(driver.length).replace("_", " ")}`;
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export function newProviderInstanceIdProblem(
  id: string,
  taken: ReadonlySet<string>,
  resolve: M = mSource,
): string | null {
  if (id.length === 0) return resolve(msg("Enter an ID."));
  if (id.length > 64) return resolve(msg("Use 64 characters or fewer for the ID."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(msg("Start the ID with a letter, then use only letters, digits, '-', or '_'."));
  }
  return taken.has(id)
    ? resolve(msg`Another provider already uses the ID ${{ id }}. Choose a different one.`)
    : null;
}

// Reusing a name or instance ID after removal must not reopen the old Claude login.
const newClaudeAccountFolder = (uuid: string) => `~/.claude-t3/${uuid}`;

/** Editing another field can copy the generated folder into the draft. Retire only that path. */
export function withoutGeneratedClaudeFolder(
  config: Record<string, unknown> | undefined,
  accountId: string,
) {
  if (config?.homePath !== newClaudeAccountFolder(accountId)) return config;
  const { homePath: _home, ...rest } = config;
  return rest;
}

export function newClaudeAccountConfig(
  uuid: string,
  config: Record<string, unknown> | undefined,
  homeLocked = false,
): Record<string, unknown> {
  // A folder copied into the draft can become managed when another environment is selected.
  const { homePath, ...rest } = config ?? {};
  if (homeLocked || homePath === "") return rest;
  return { ...rest, homePath: homePath ?? newClaudeAccountFolder(uuid) };
}

const CHATGPT_NAME_PREFIX = "ChatGPT - ";

export const newChatGptAccountId = (uuid: string) => ProviderInstanceId.make(`codex_${uuid}`);

export const newChatGptAccount = (name: string): ProviderInstanceConfig => ({
  driver: CODEX_DRIVER,
  displayName: `${CHATGPT_NAME_PREFIX}${name.trim()}`,
  enabled: true,
  config: { enabled: true, setupMode: "managed" },
});

/** The instance a draft adds. Codex added by name uses its own CLI, not ChatGPT's runtime. */
export function newProviderInstance(draft: NewProviderDraft): ProviderInstanceConfig {
  if (draft.chatGptId !== undefined) return newChatGptAccount(draft.label);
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
  const allowed = (option: NewProviderOption) =>
    environments.some(
      ({ config }) => config !== null && newProviderDenial(config.managedPolicy, option) === null,
    );
  const options = (featured: boolean) =>
    NEW_PROVIDER_DEFINITIONS.filter((definition) => (definition.featured !== false) === featured)
      .flatMap(({ driverKind, label, badgeLabel }): NewProviderOption[] => [
        { key: driverKind, driverKind, label, ...(badgeLabel === undefined ? {} : { badgeLabel }) },
        ...(driverKind === CODEX_DRIVER ? [CHATGPT_OPTION] : []),
      ])
      .filter(allowed);
  return {
    featured: options(true),
    more: options(false),
    agents: ACP_OPTIONS.filter(allowed),
  };
}

/** Why the policy rules a provider out. Owning Codex's launch settings rules out ChatGPT's. */
function newProviderDenial(
  policy: ManagedPolicySummary | undefined,
  { key, driverKind }: Pick<NewProviderOption, "key" | "driverKind">,
): Msg | string | null {
  const denial = managedProviderEnableDenial(policy, driverKind) ?? managedInstanceDenial(policy);
  if (denial !== null) return denial;
  return policy !== undefined &&
    key === CHATGPT_KEY &&
    managedInstanceLocks(policy, driverKind)?.configKeys.has("setupMode")
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

/** Set when the policy owns the instance, or every instance when no ID is given. */
const managedInstanceDenial = (policy: ManagedPolicySummary | undefined, instanceId = "") =>
  policy !== undefined && isManagedSettingPath(policy, `providerInstances.${instanceId}`)
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;

/** Why a provider can't be added on a connected environment, or null when it can. */
function newProviderLock(
  environment: ProvidersEnvironment,
  option: Pick<NewProviderOption, "key" | "driverKind">,
) {
  if (!environment.canManage) {
    return msg("This session can view providers but can't change their settings.");
  }
  return newProviderDenial(environment.config?.managedPolicy, option);
}

/**
 * Whether the provider's own program is on an environment, as far as an instance there that uses
 * the usual one has checked. Null when nothing has: one that is off reports "not installed" unasked.
 */
function providerProgramFound(
  { providers, config }: Pick<ProvidersEnvironment, "providers" | "config">,
  driver: ProviderDriverKind,
): "found" | "installable" | "missing" | null {
  const checked = providers.filter(
    (provider: ServerProvider) =>
      provider.driver === driver &&
      provider.enabled &&
      provider.status !== "disabled" &&
      isProviderAvailable(provider) &&
      !isProviderCheckPending(provider) &&
      !hasOwnProgram(config?.settings.providerInstances[provider.instanceId]?.config),
  );
  if (checked.length === 0) return null;
  if (checked.some(({ installed }) => installed)) return "found";
  return checked.some(({ setup }) => setup?.canInstall === true) ? "installable" : "missing";
}

const hasOwnProgram = (config: unknown): boolean =>
  typeof config === "object" &&
  config !== null &&
  "binaryPath" in config &&
  typeof config.binaryPath === "string" &&
  config.binaryPath.trim().length > 0;

/** The intended instance. Each destination can manage its own Claude folder. */
export interface SentProvider {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
}

export type NewProviderChoice = EnvironmentFormChoice<ProvidersEnvironment, SentProvider>;

export const sameSentProvider = (left: SentProvider, right: SentProvider) =>
  left.instanceId === right.instanceId &&
  JSON.stringify(left.instance) === JSON.stringify(right.instance);

const configOf = ({ config }: ProviderInstanceConfig): Record<string, unknown> =>
  config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};

/** A generated folder identifies the create even if another client already edited the account. */
export function holdsClaudeAccount(
  instance: ProviderInstanceConfig | undefined,
  accountId: string | undefined,
): boolean {
  return (
    accountId !== undefined &&
    instance?.driver === "claudeAgent" &&
    configOf(instance).homePath === newClaudeAccountFolder(accountId)
  );
}

function withoutClaudeFolder(instance: ProviderInstanceConfig): ProviderInstanceConfig {
  const { homePath: _home, ...rest } = configOf(instance);
  return withProviderConfig(instance, Object.keys(rest).length === 0 ? undefined : rest);
}

function instanceForDestination(
  instance: ProviderInstanceConfig,
  { config }: ProvidersEnvironment,
) {
  return instance.driver === "claudeAgent" &&
    managedInstanceLocks(config?.managedPolicy, instance.driver)?.configKeys.has("homePath")
    ? withoutClaudeFolder(instance)
    : instance;
}

/** Whether an environment holds the instance as it was sent. It never sends a secret's value back. */
function holdsSentProvider(
  held: ProviderInstanceConfig | undefined,
  sent: ProviderInstanceConfig,
  claudeAccountId: string | undefined,
): boolean {
  if (holdsClaudeAccount(sent, claudeAccountId) && holdsClaudeAccount(held, claudeAccountId)) {
    return true;
  }
  if (
    held === undefined ||
    held.driver !== sent.driver ||
    held.enabled !== sent.enabled ||
    held.displayName !== sent.displayName ||
    held.accentColor !== sent.accentColor
  ) {
    return false;
  }
  const definition = providerClients.get(sent.driver);
  const secretKeys = new Set(
    (definition === undefined ? [] : deriveProviderSettingsFields(definition))
      .filter(({ secret }) => secret === true)
      .map(({ key }) => key),
  );
  const [heldConfig, sentConfig] = [configOf(held), configOf(sent)];
  const comparable = (variables: ProviderInstanceConfig["environment"] = []) =>
    JSON.stringify(
      variables.map(({ name, sensitive, value }) => [name, sensitive, sensitive ? null : value]),
    );
  return (
    [...new Set([...Object.keys(heldConfig), ...Object.keys(sentConfig)])].every(
      (key) =>
        secretKeys.has(key) || JSON.stringify(heldConfig[key]) === JSON.stringify(sentConfig[key]),
    ) && comparable(held.environment) === comparable(sent.environment)
  );
}

/**
 * The environments Add provider lists, and the ones its next save goes to. One whose reply was lost
 * counts as saved once it reports the instance as sent or with its unique Claude folder.
 */
function newProviderTargets(
  environments: ReadonlyArray<ProvidersEnvironment>,
  option: Pick<NewProviderOption, "key" | "driverKind">,
  { draft: { agent }, claudeAccountId }: NewProviderEntry,
  choice: NewProviderChoice,
) {
  const { attempt } = choice;
  /** Under an ID other than the one this form gave it. */
  const hasAgent = ({ config }: ProvidersEnvironment) => {
    if (agent === undefined) return false;
    const others = Object.fromEntries(
      Object.entries(config?.settings.providerInstances ?? {}).filter(
        ([id]) => id !== attempt?.draft.instanceId,
      ),
    );
    return isConfiguredAcpRegistryAgent(others, agent.id);
  };
  const targetsWith = (lock: (environment: ProvidersEnvironment) => Msg | string | null) =>
    environmentFormTargets({
      environments,
      // Where the agent already is, there is nothing to add, so the save doesn't wait for it.
      choice: {
        ...choice,
        picked: new Set(
          environments.flatMap((environment) =>
            choice.picked.has(environment.environmentId) && !hasAgent(environment)
              ? [environment.environmentId]
              : [],
          ),
        ),
      },
      landed: (attempt?.outcome.failed ?? []).flatMap(({ environment, refused }) => {
        const { environmentId } = environment;
        // Nothing was sent there, so what it holds is another account, whose secret may differ.
        if (refused === true && !choice.doubted.has(environmentId)) return [];
        const now = environments.find((entry) => entry.environmentId === environmentId);
        const { instanceId, instance } = attempt!.draft;
        const held = now?.config?.settings.providerInstances[instanceId];
        if (!held || !now) return [];
        // A policy can supply a folder that wasn't part of our write.
        return holdsSentProvider(
          instanceForDestination(held, now),
          instanceForDestination(instance, environment),
          claudeAccountId,
        )
          ? [environmentId]
          : [];
      }),
      ready: isReady,
      lock,
      lists: () => true,
    });
  const lockOf = (environment: ProvidersEnvironment) =>
    hasAgent(environment) ? msg("Already added") : newProviderLock(environment, option);
  let targets = targetsWith(lockOf);
  if (targets.fixed && attempt !== null && containsSecretReference(attempt.draft.instance)) {
    // The others would get the very same reference, which names a secret they don't have.
    const { saved, failed } = attempt.outcome;
    const owners = new Set([
      ...choice.saved,
      ...saved.map(({ environmentId }) => environmentId),
      ...failed.map(({ environment }) => environment.environmentId),
    ]);
    targets = targetsWith((environment) =>
      owners.has(environment.environmentId)
        ? lockOf(environment)
        : msg("The details use a secret of another environment. Add the provider here separately."),
    );
  }
  const { listed } = targets;
  return {
    ...targets,
    // The ones that can take it come first.
    listed: [
      ...listed.filter(({ blocked }) => blocked === null),
      ...listed.filter(({ blocked }) => blocked !== null),
    ],
    /** Something is chosen, but nothing can be sent there now. */
    stuck: targets.chosen.length === 0 && targets.waiting.length > 0,
  };
}

/** The form as it was sent, for once that can't change any more. */
const sentEntry = ({ instance }: SentProvider, chatGpt: boolean): NewProviderEntry => ({
  draft: {
    driver: instance.driver,
    label: (instance.displayName ?? "").slice(chatGpt ? CHATGPT_NAME_PREFIX.length : 0),
    accentColor: instance.accentColor ?? "",
    instanceIdOverride: null,
    config: configOf(instance),
    environment: instance.environment,
  },
  // Its own revision, so inputs that keep their text are mounted again with what was sent.
  texts: { ...EMPTY_PROVIDER_DRAFT, revision: -1 },
  named: true,
  variables: (instance.environment ?? []).map((variable, index) => ({
    id: -1 - index,
    form: providerVariableForm(variable),
  })),
  secrets: {},
});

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
  /** Downloads an ACP agent there, which has to work before the agent is added. */
  prepare: (
    environmentId: EnvironmentId,
    agentId: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>,
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> {
  return writeToEnvironments(environments, async (environment) => {
    const { environmentId, config } = environment;
    const denial = managedInstanceDenial(config?.managedPolicy, instanceId);
    if (denial !== null) return { refused: denial };
    if (currentInstances(environmentId)?.[instanceId] !== undefined) {
      return {
        refused: msg`Another provider already uses the ID ${{ id: instanceId }}. Choose a different one.`,
      };
    }
    const agentId = acpAgentToPrepare(instance);
    if (agentId !== null) {
      const prepared = await prepare(environmentId, agentId);
      if (prepared._tag === "Failure") return prepared;
    }
    return create(environmentId, {
      operation: "create",
      instanceId,
      instance: instanceForDestination(instance, environment),
    });
  });
}

const providerName = (driver: ProviderDriverKind) =>
  providerClients.get(driver)?.label ?? String(driver);

/** Where the provider is known to be missing, and where nothing has looked yet. */
function missingProviderPrograms(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: Pick<NewProviderDraft, "driver" | "config" | "chatGptId">,
) {
  if (
    draft.chatGptId !== undefined ||
    draft.driver === ACP_REGISTRY_DRIVER ||
    hasOwnProgram(draft.config)
  ) {
    return { missing: [], installable: false, unchecked: false };
  }
  const programs = environments.map((environment) => ({
    environment,
    state: providerProgramFound(environment, draft.driver),
  }));
  const missing = programs.filter(({ state }) => state === "missing" || state === "installable");
  return {
    missing: missing.map(({ environment }) => environment),
    /** Whether signing in can install every one that is missing. */
    installable: missing.every(({ state }) => state === "installable"),
    unchecked: programs.some(({ state }) => state === null),
  };
}

/** Says a chosen environment lacks the provider's program before it is added there. */
function missingProviderProgramsNote(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: Pick<NewProviderDraft, "driver" | "config" | "chatGptId">,
): string | Msg | null {
  const provider = providerName(draft.driver);
  const { missing, installable, unchecked } = missingProviderPrograms(environments, draft);
  if (missing.length > 0) {
    const labels = missing.map(({ label }) => label).join(", ");
    if (environments.length === 1) {
      return installable
        ? msg`${{ provider }} isn't installed. You can install it when you sign in.`
        : msg`${{ provider }} isn't installed. You can add it now, and it works once it is.`;
    }
    return installable
      ? msg`${{ provider }} isn't installed on ${{ environments: labels }}. You can install it there when you sign in.`
      : msg`${{ provider }} isn't installed on ${{ environments: labels }}. You can add it now, and it works there once it is.`;
  }
  return unchecked
    ? msg`T3 Code checks whether ${{ provider }} is installed once you add it.`
    : null;
}

/**
 * Describes a draft as if it were added, for the forms of an instance's own page. A field pinned on
 * any environment is locked, except that each destination applies its own Claude folder policy.
 */
function describeNewProvider(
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
  if (locks.length === 0) return first;
  const configKeys = new Set(locks.flatMap((lock) => [...lock.configKeys]));
  if (
    draft.driver === "claudeAgent" &&
    descriptions.some((item) => !item.locks?.configKeys.has("homePath"))
  ) {
    configKeys.delete("homePath");
  }
  return { ...first, locks: { ...locks[0]!, configKeys } };
}

export const MULTIPLE_ACCOUNTS_FAQ_URL =
  "https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider";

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

/** The Add provider form. Each provider keeps what was entered for it, so Back loses nothing. */
export interface NewProviderForm {
  readonly option: NewProviderOption | null;
  readonly drafts: Readonly<Record<string, NewProviderEntry>>;
  readonly choice: NewProviderChoice;
  /** Whether a save was tried, after which problems show. */
  readonly attempted: boolean;
}

export interface NewProviderVariable {
  readonly id: number;
  readonly form: ProviderVariableForm;
}

const BLANK_SECRET: SecretSettingDraft = { sourceId: null, text: "" };
let addedVariables = 0;

export const newProviderVariable = (): NewProviderVariable => ({
  id: ++addedVariables,
  form: providerVariableForm(null),
});

const isBlankVariable = ({ form }: NewProviderVariable): boolean =>
  form.name.trim() === "" && isBlankSecretDraft(form.value);

interface NewProviderEntry {
  readonly draft: NewProviderDraft;
  /** Stable while editing, separate from user input so choosing Claude alone isn't an edit. */
  readonly claudeAccountId?: string;
  /** The provider's own text settings as typed, valid or not. */
  readonly texts: ProviderInstanceDraft;
  /** Whether the user typed a name. Until then it follows what the environments have. */
  readonly named: boolean;
  /** A command's environment variables as typed. A blank one doesn't count. */
  readonly variables: ReadonlyArray<NewProviderVariable>;
  /** Secrets as typed, by setting. */
  readonly secrets: Readonly<Record<string, SecretSettingDraft>>;
}

/** Starts on the only environment there is. With several the user picks: an account is a choice. */
export const newProviderForm = (
  environments: ReadonlyArray<ProvidersEnvironment>,
): NewProviderForm => ({
  option: null,
  drafts: {},
  choice: environmentFormChoice(
    environments.length === 1 ? environments.map(({ environmentId }) => environmentId) : [],
  ),
  attempted: false,
});

/** Picks a provider. One that was already saved somewhere doesn't carry over to the next. */
export function chooseNewProvider(
  form: NewProviderForm,
  option: NewProviderOption,
  uuid: () => string,
  resolve: M = mSource,
): NewProviderForm {
  const { key } = option;
  // A save on its way belongs to the provider it was started for.
  if (form.option?.key === key || form.choice.saving.size > 0) return form;
  const drafts = { ...form.drafts };
  // Back from sign-in can leave a saved folder (or a save whose reply was lost) in the draft.
  if (
    form.option?.driverKind === "claudeAgent" &&
    (form.choice.saved.size > 0 || form.choice.doubted.size > 0)
  ) {
    delete drafts[form.option.key];
  }
  drafts[key] ??= {
    draft: newProviderDraft(option, uuid, resolve),
    ...(option.driverKind === "claudeAgent" ? { claudeAccountId: uuid() } : {}),
    texts: EMPTY_PROVIDER_DRAFT,
    named: false,
    variables: [],
    secrets: {},
  };
  return {
    option,
    drafts,
    choice: environmentFormChoice([...form.choice.picked]),
    attempted: false,
  };
}

/** Picks the registry agent to add. Another one starts over, also where the last one was saved. */
export function chooseAcpAgent(
  form: NewProviderForm,
  agent: AcpRegistrySearchAgent,
): NewProviderForm {
  const entry = form.option === null ? undefined : form.drafts[form.option.key];
  if (entry?.draft.agent?.id === agent.id || form.choice.saving.size > 0) return form;
  return updateEntry(
    { ...form, choice: environmentFormChoice([...form.choice.picked]), attempted: false },
    ({ draft }) => ({
      draft: {
        driver: draft.driver,
        agent,
        label: agent.name,
        accentColor: "",
        instanceIdOverride: null,
        config: acpRegistryAgentConfig(agent),
      },
      texts: EMPTY_PROVIDER_DRAFT,
      named: false,
    }),
  );
}

const withoutReferences = (entry: NewProviderEntry): NewProviderEntry => ({
  ...entry,
  secrets: Object.fromEntries(
    Object.entries(entry.secrets).filter(([, { sourceId }]) => sourceId === null),
  ),
  variables: entry.variables.map((variable) =>
    variable.form.value.sourceId === null
      ? variable
      : { ...variable, form: { ...variable.form, value: BLANK_SECRET } },
  ),
});

/** Picks an environment or lets it go. A secret reference names one environment's own, so it goes. */
export const toggleNewProviderEnvironment = (
  form: NewProviderForm,
  environmentId: EnvironmentId,
): NewProviderForm => ({
  ...form,
  drafts: Object.fromEntries(
    Object.entries(form.drafts).map(([key, entry]) => [key, withoutReferences(entry)]),
  ),
  choice: toggleFormEnvironment(form.choice, environmentId),
});

function updateEntry(
  form: NewProviderForm,
  update: (entry: NewProviderEntry) => Partial<NewProviderEntry>,
): NewProviderForm {
  const key = form.option?.key;
  const entry = key === undefined ? undefined : form.drafts[key];
  return key === undefined || entry === undefined
    ? form
    : { ...form, drafts: { ...form.drafts, [key]: { ...entry, ...update(entry) } } };
}

export const updateNewProvider = (
  form: NewProviderForm,
  patch: Partial<Omit<NewProviderDraft, "driver" | "instanceIdOverride">>,
): NewProviderForm =>
  updateEntry(form, ({ draft, named }) => ({
    draft: { ...draft, ...patch },
    named: named || patch.label !== undefined,
  }));

function unconfirmedClaudeId({ attempt, doubted }: NewProviderChoice, accountId?: string) {
  const sent = attempt?.draft;
  return doubted.size > 0 && sent && holdsClaudeAccount(sent.instance, accountId)
    ? sent.instanceId
    : null;
}

export function updateNewProviderId(
  form: NewProviderForm,
  instanceIdOverride: string,
  uuid: () => string,
): NewProviderForm {
  const entry = form.option && form.drafts[form.option.key];
  if (!entry || form.choice.saving.size || form.choice.saved.size) return form;
  const { claudeAccountId } = entry;
  const pending = unconfirmedClaudeId(form.choice, claudeAccountId);
  const draft = { ...entry.draft, instanceIdOverride };
  if (!claudeAccountId || !pending || instanceIdOverride === pending) {
    return updateEntry(form, () => ({ draft }));
  }
  // A late confirmation for the old ID must not finish the new account's form.
  return updateEntry({ ...form, choice: environmentFormChoice([...form.choice.picked]) }, () => ({
    draft: { ...draft, config: withoutGeneratedClaudeFolder(draft.config, claudeAccountId) },
    claudeAccountId: uuid(),
  }));
}

export const updateNewProviderText = (
  form: NewProviderForm,
  instance: ProviderInstanceConfig,
  id: ProviderTextId,
  text: string,
): NewProviderForm =>
  updateEntry(form, ({ texts }) => ({ texts: withProviderDraftText(texts, instance, id, text) }));

/** Takes the settings of an instance edited by the forms of an instance's own page. */
export const applyNewProviderInstance = (
  form: NewProviderForm,
  { config }: ProviderInstanceConfig,
): NewProviderForm =>
  updateNewProvider(form, { config: config as Record<string, unknown> | undefined });

export const updateNewProviderArguments = (
  form: NewProviderForm,
  instance: ProviderInstanceConfig,
  rows: ReadonlyArray<ArgumentRow>,
): NewProviderForm =>
  updateEntry(form, ({ texts }) => ({ texts: withProviderDraftArguments(texts, instance, rows) }));

const ACP_AGENT_ID = /^[a-z0-9][a-z0-9._-]*$/;

/** What an agent entered by hand still lacks: its registry ID, or the command it runs. */
export function acpManualProblems({
  config,
}: Pick<ProviderInstanceConfig, "config">): ReadonlyArray<ProviderTextId> {
  if (readProviderConfigText(config, "source") === "local") {
    return readProviderConfigText(config, "commandPath") === null ? ["config.commandPath"] : [];
  }
  const agentId = readProviderConfigText(config, "agentId");
  return agentId !== null && ACP_AGENT_ID.test(agentId) ? [] : ["config.agentId"];
}

/** Keeps a secret as typed, valid or not, so leaving its page loses nothing. */
export const updateNewProviderSecret = (
  form: NewProviderForm,
  id: string,
  secret: SecretSettingDraft,
): NewProviderForm =>
  updateEntry(form, ({ secrets }) => ({ secrets: { ...secrets, [id]: secret } }));

/** Keeps a variable as typed, valid or not. Null removes it. */
export const updateNewProviderVariable = (
  form: NewProviderForm,
  id: number,
  next: ProviderVariableForm | null,
): NewProviderForm =>
  updateEntry(form, ({ variables }) => {
    const others = variables.filter((variable) => variable.id !== id);
    if (next === null) return { variables: others };
    return {
      variables:
        others.length === variables.length
          ? [...variables, { id, form: next }]
          : variables.map((variable) => (variable.id === id ? { id, form: next } : variable)),
    };
  });

/** Where a secret can come from. A reference names one environment's own, so several take none. */
function newProviderSources(
  picked: ReadonlyArray<ProvidersEnvironment>,
  setting: Pick<ProviderSecretSetting, "acceptsReference" | "saved">,
  resolve: M,
) {
  const config = picked.length === 1 ? picked[0]!.config : null;
  return setting.acceptsReference && config !== null
    ? settingSecretSources(config, setting.saved, resolve)
    : [];
}

/** Whether closing the form would lose something: a chosen environment or anything entered. */
export const hasNewProviderInput = (
  form: NewProviderForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
): boolean =>
  (environments.length > 1 && form.choice.picked.size > 0) ||
  Object.values(form.drafts).some(
    ({ draft, texts, named, secrets, variables }) =>
      named ||
      draft.accentColor !== "" ||
      draft.instanceIdOverride !== null ||
      draft.config !== undefined ||
      hasProviderDraft(texts) ||
      !variables.every(isBlankVariable) ||
      Object.values(secrets).some((secret) => !isBlankSecretDraft(secret)),
  );

/** What to ask before the sheet closes, or null when closing it loses nothing. */
export function newProviderCloseQuestion(
  form: NewProviderForm,
  view: NewProviderView | null,
  environments: ReadonlyArray<ProvidersEnvironment>,
) {
  if (view?.targets.complete === true) return null;
  if (form.choice.saving.size > 0) {
    return {
      title: msg("Close while it's being added?"),
      message: msg("It's still added once that finishes."),
      stay: msg("Keep open"),
      leave: msg("Close"),
    };
  }
  return hasNewProviderInput(form, environments)
    ? {
        title: msg("Discard changes?"),
        message: msg("Your unsaved changes will be lost."),
        stay: msg("Keep editing"),
        leave: msg("Discard changes"),
      }
    : null;
}

/** What to say when a save fails after its sheet was closed, or null when all of it worked. */
export const newProviderLateFailure = (
  outcome: EnvironmentWriteOutcome<ProvidersEnvironment>,
  title: string,
  resolve: M,
): { readonly title: string; readonly message: string } | null =>
  outcome.failed.length === 0
    ? null
    : {
        title: resolve(msg`Could not add ${{ provider: title }}`),
        message: outcome.failed
          .map(({ environment, reason }) => `${environment.label}: ${reason(resolve)}`)
          .join("\n"),
      };

export type NewProviderProblem = "name" | "id" | "variables" | ProviderTextId;

/**
 * The provider's own name is ignored for another account, which then goes by its ID. So the form
 * asks for one that the lists show as it is.
 */
export function newProviderNameProblem(
  { driver, label, chatGptId }: Pick<NewProviderDraft, "driver" | "label" | "chatGptId">,
  instanceId: ProviderInstanceId,
  resolve: M,
): string | null {
  const name = label.trim();
  if (instanceId === defaultInstanceIdForDriver(driver)) return null;
  if (name === "") return resolve(msg("Enter a name."));
  // A ChatGPT account's name is added to "ChatGPT", so any will do.
  if (chatGptId !== undefined) return null;
  return resolveProviderInstanceDisplayName({ instanceId, driver, displayName: name }) === name
    ? null
    : resolve(
        msg`T3 Code uses the name ${{ name }} for the provider itself. Choose another one for this account.`,
      );
}

/** Puts the typed secrets into the draft, and tells which ones can't be saved as they are. */
function applySecrets(
  draft: NewProviderDraft,
  secrets: NewProviderEntry["secrets"],
  describe: (draft: NewProviderDraft) => ProviderInstanceDescription | undefined,
  picked: ReadonlyArray<ProvidersEnvironment>,
  resolve: M,
) {
  let { config, environment } = draft;
  const secretProblems: ProviderTextId[] = [];
  for (const [id, typed] of Object.entries(secrets)) {
    const description = describe({ ...draft, config, environment });
    const setting = description && providerSecretSettings(description).find((s) => s.id === id);
    if (setting === undefined) continue;
    const settled = settleProviderSecret(
      setting,
      typed,
      newProviderSources(picked, setting, resolve),
      resolve,
    );
    if ("problem" in settled) secretProblems.push(id as ProviderTextId);
    else if (settled.next !== null) {
      config = settled.next.config as NewProviderDraft["config"];
      environment = settled.next.environment;
    }
  }
  return { withSecrets: { ...draft, config, environment }, secretProblems };
}

/** Puts a command's typed variables into the draft, and tells what is wrong with the others. */
function applyVariables(
  draft: NewProviderDraft,
  variables: ReadonlyArray<NewProviderVariable>,
  describe: (draft: NewProviderDraft) => ProviderInstanceDescription | undefined,
  picked: ReadonlyArray<ProvidersEnvironment>,
  resolve: M,
) {
  let { environment } = draft;
  const variableProblems = new Map<number, string>();
  for (const variable of variables) {
    const description = describe({ ...draft, environment });
    if (description?.hasCommandArguments !== true || isBlankVariable(variable)) continue;
    const { form } = variable;
    const sources = variableSources(picked, form, resolve);
    const settled = settleProviderVariable(description, null, form, sources, resolve);
    if ("problem" in settled) variableProblems.set(variable.id, settled.problem);
    else environment = settled.next.environment;
  }
  return { edited: { ...draft, environment }, variableProblems };
}

const variableSources = (
  picked: ReadonlyArray<ProvidersEnvironment>,
  { sensitive }: ProviderVariableForm,
  resolve: M,
) => newProviderSources(picked, { acceptsReference: sensitive, saved: undefined }, resolve);

/** One of the new command's variables, for its own page: as typed, and what is wrong with it. */
export function newProviderVariablePage(
  { variables, variableProblems, picked, targets }: NewProviderView,
  id: number,
  resolve: M = mSource,
) {
  const variable = variables.find((entry) => entry.id === id);
  return variable === undefined || targets.fixed
    ? null
    : {
        form: variable.form,
        sources: variableSources(picked, variable.form, resolve),
        problem: variableProblems.get(id),
      };
}

/** One of the new provider's secrets, for its own page: as typed, and what is wrong with it. */
export function newProviderSecret(
  { secretForms, secrets, picked, targets }: NewProviderView,
  id: string,
  resolve: M = mSource,
) {
  const setting =
    secretForms === undefined || targets.fixed
      ? undefined
      : providerSecretSettings(secretForms).find((entry) => entry.id === id);
  if (setting === undefined) return null;
  const draft = secrets[id] ?? providerSecretDraft(setting);
  const sources = newProviderSources(picked, setting, resolve);
  const settled = settleProviderSecret(setting, draft, sources, resolve);
  return { setting, draft, sources, problem: "problem" in settled ? settled.problem : undefined };
}

/** What the form's pages show, from the environments as they are now. */
export function newProviderView(
  form: NewProviderForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
) {
  const { option } = form;
  const entry = option === null ? undefined : form.drafts[option.key];
  if (option === null || entry === undefined) return null;
  const { driver } = entry.draft;
  const chatGpt = entry.draft.chatGptId !== undefined;
  const targets = newProviderTargets(environments, option, entry, form.choice);
  const { attempt } = form.choice;
  const picked = targets.listed.flatMap((item) => (item.picked ? [item.environment] : []));
  const ready = picked.filter(isReady);
  // Once an environment has it, or may, the others get the very same one.
  const sentBefore = targets.fixed && attempt !== null ? attempt.draft : null;
  const shown = sentBefore === null ? entry : sentEntry(sentBefore, chatGpt);
  const { texts, secrets, variables } = shown;
  const taken = takenProviderInstanceIds(...ready.map(({ config }) => config.settings));
  // Only the provider's first account goes by the provider's own name.
  const needsName = !chatGpt && taken.has(defaultInstanceIdForDriver(driver));
  const draft: NewProviderDraft = {
    ...shown.draft,
    config:
      shown.claudeAccountId === undefined
        ? shown.draft.config
        : newClaudeAccountConfig(shown.claudeAccountId, shown.draft.config),
    label: shown.named || !needsName ? shown.draft.label : "",
  };
  const describe = (edited: NewProviderDraft) =>
    // An environment that is away doesn't take the details with it.
    describeNewProvider(ready.length > 0 ? ready : environments.filter(isReady), edited, resolve);
  const secretForms = describe(draft);
  const { withSecrets, secretProblems } = applySecrets(draft, secrets, describe, picked, resolve);
  const { edited: complete, variableProblems } = applyVariables(
    withSecrets,
    // What was sent is complete, and its secrets are not shown again.
    sentBefore === null ? variables : [],
    describe,
    picked,
    resolve,
  );
  const description = describe(complete);
  // A create can still land after reconnect. Keep its ID so the server can reject a duplicate.
  const instanceId =
    sentBefore?.instanceId ??
    draft.chatGptId ??
    unconfirmedClaudeId(form.choice, entry.claudeAccountId) ??
    newProviderInstanceId(draft, taken);
  const idProblem =
    sentBefore === null ? newProviderInstanceIdProblem(instanceId, taken, resolve) : null;
  const nameProblem =
    sentBefore === null && idProblem === null
      ? newProviderNameProblem(draft, ProviderInstanceId.make(instanceId), resolve)
      : null;
  // Keep the intended folder even if only managed destinations are connected on the first save.
  const managedHome = driver === "claudeAgent" && description?.locks?.configKeys.has("homePath");
  let intended = description;
  if (managedHome && description?.locks) {
    const configKeys = new Set(description.locks.configKeys);
    configKeys.delete("homePath");
    intended = { ...description, locks: { ...description.locks, configKeys } };
  }
  const edited = intended === undefined ? null : applyProviderDraft(texts, intended);
  const problems: ReadonlyArray<NewProviderProblem> =
    sentBefore !== null || description === undefined
      ? []
      : [
          ...(nameProblem === null ? [] : (["name"] as const)),
          ...(idProblem === null ? [] : (["id"] as const)),
          ...providerDraftProblems(texts, description),
          ...secretProblems,
          ...(option.key === ACP_MANUAL_KEY && edited !== null ? acpManualProblems(edited) : []),
          ...(variableProblems.size > 0 ? (["variables"] as const) : []),
        ];
  const sent: SentProvider | null =
    sentBefore ??
    (edited === null || problems.length > 0
      ? null
      : {
          instanceId: ProviderInstanceId.make(instanceId),
          instance: edited,
        });
  return {
    option,
    /** Such as "Codex", which a ChatGPT account runs on. */
    provider: providerName(draft.driver),
    /** Takes a name and nothing else. */
    chatGpt,
    agent: entry.draft.agent,
    /** The chosen environments, also where the picked agent already is. */
    searched: environments.filter(({ environmentId }) => form.choice.picked.has(environmentId)),
    title: entry.draft.agent?.name ?? resolve(option.label),
    /** The provider's own settings, which a searched agent and a ChatGPT account come with. */
    hasOwnSettings: !chatGpt && option.key !== ACP_AGENT_KEY,
    /** A command takes its variables with it. Any other provider gets them on its own page. */
    takesVariables: description?.hasCommandArguments === true,
    /** Adding it downloads the agent first, which can take minutes. */
    downloads: edited !== null && acpAgentToPrepare(edited) !== null,
    draft,
    /** Whether the provider has an account there, so that a name of its own is needed. */
    needsName,
    nameProblem,
    texts,
    secrets,
    variables,
    variableProblems,
    /** The ones worth listing. */
    listedVariables: variables.filter((variable) => !isBlankVariable(variable)),
    /** The settings before any secret was typed, which the secrets' own pages start from. */
    secretForms,
    targets,
    /** Whether the user picks environments at all. */
    several: environments.length > 1,
    picked,
    description:
      managedHome && description
        ? { ...description, instance: withoutClaudeFolder(description.instance) }
        : description,
    instanceId,
    idProblem,
    problems,
    sent,
    programNote: targets.fixed ? null : missingProviderProgramsNote(ready, draft),
    /** The environments that have it now. */
    added: environments.filter(({ environmentId }) => targets.reached.has(environmentId)),
  };
}

/** Whether an account that was just added can still be signed in to, now or later. */
export const newProviderAwaitsSignIn = (
  added: ReadonlyArray<Pick<ProvidersEnvironment, "providers">>,
  sent: SentProvider,
): boolean =>
  added.some((environment) => {
    const { account } = newProviderSignIn(environment, sent);
    return account !== null && account.auth.status !== "authenticated";
  });

export type NewProviderView = NonNullable<ReturnType<typeof newProviderView>>;

/** An environment's row while choosing: why it can't be picked, or that the program is missing. */
export function newProviderEnvironmentNote(
  { provider, draft }: Pick<NewProviderView, "provider" | "draft">,
  { environment, saved, blocked }: FormEnvironment<ProvidersEnvironment>,
): string | Msg | null {
  if (saved) return msg({ context: "an environment a form was saved on" })`Saved`;
  if (blocked !== null) return blocked;
  return missingProviderPrograms([environment], draft).missing.length > 0
    ? msg`${{ provider }} isn't installed`
    : null;
}

/**
 * What the sign-in step shows for an environment the provider was just added to: its account, if
 * T3 Code can sign it in, and how it is doing, if it can't or an agent failed its checks.
 */
export function newProviderSignIn(
  { providers }: Pick<ProvidersEnvironment, "providers">,
  { instanceId }: SentProvider,
  resolve: M = mSource,
): {
  readonly account: ServerProvider | null;
  readonly status: {
    readonly tone: "muted" | "warning";
    readonly title: string;
    readonly detail: string | null;
  } | null;
} {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  // An agent that can't run looks like one without a sign-in unless its failure is shown.
  const failed =
    provider?.driver === ACP_REGISTRY_DRIVER &&
    provider.installed &&
    (provider.status === "warning" || provider.status === "error");
  const account =
    provider !== undefined &&
    canManageProviderAccount(provider) &&
    (!failed || provider.setup?.canAuthenticate === true)
      ? provider
      : null;
  if (account !== null && !failed) return { account, status: null };
  const { headline, detail } = getProviderSummary(provider, resolve);
  return { account, status: { tone: failed ? "warning" : "muted", title: headline, detail } };
}
