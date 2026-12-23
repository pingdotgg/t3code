import {
  containsSecretReference,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  isManagedSettingPath,
  isProviderAvailable,
  type ManagedPolicySummary,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  type EnvironmentFormChoice,
  environmentFormChoice,
  environmentFormTargets,
  type FormEnvironment,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import { type EnvironmentWriteOutcome, writeToEnvironments } from "./environmentMatrix.ts";
import { providerClients } from "./providerClients.ts";
import {
  applyProviderDraft,
  EMPTY_PROVIDER_DRAFT,
  hasProviderDraft,
  providerDraftProblems,
  type ProviderInstanceDraft,
  type ProviderTextId,
  withProviderDraftText,
} from "./providerInstanceDraft.ts";
import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";
import {
  canManageProviderAccount,
  describeProviderInstance,
  managedInstanceLocks,
  managedProviderEnableDenial,
  type ProviderInstanceDescription,
} from "./providerInstanceSettings.ts";
import {
  providerSecretDraft,
  type ProviderSecretSetting,
  providerSecretSettings,
  settleProviderSecret,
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
  "driverKind" | "label" | "badgeLabel"
> {
  readonly key: string;
  readonly note?: string;
}

const CHATGPT_KEY = "chatgpt";

/** Codex on a ChatGPT account, with a runtime AgentVela installs and signs in itself. */
const CHATGPT_OPTION: NewProviderOption = {
  key: CHATGPT_KEY,
  driverKind: CODEX_DRIVER,
  label: "ChatGPT",
  note: msg("Codex with your ChatGPT subscription"),
};

/** The providers Add provider offers by name; ACP Registry agents are found by searching. */
export const NEW_PROVIDER_DEFINITIONS: ReadonlyArray<ProviderClientDefinition> =
  providerClients.definitions.filter(({ driverKind }) => driverKind !== ACP_REGISTRY_DRIVER);

/** What the user chose for a provider that isn't added yet. */
export interface NewProviderDraft {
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
  resolve: MFunctionType,
): NewProviderDraft => ({
  ...(option.key === CHATGPT_KEY ? { chatGptId: newChatGptAccountId(uuid()) } : {}),
  driver: option.driverKind,
  label:
    option.key === CHATGPT_KEY
      ? resolve(msg("Personal", { $context: "default name for a ChatGPT account" }))
      : option.label,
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
  resolve: MFunctionType = mFallback,
): string | null {
  if (id.length === 0) return resolve(msg("Instance ID is required."));
  if (id.length > 64) return resolve(msg("Instance ID must be 64 characters or fewer."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(
      msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
    );
  }
  return taken.has(id) ? resolve(msg("An instance named ''{id}'' already exists.", { id })) : null;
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
  return { featured: options(true), more: options(false) };
}

/** Why the policy rules a provider out. Owning Codex's launch settings rules out ChatGPT's. */
function newProviderDenial(
  policy: ManagedPolicySummary | undefined,
  { key, driverKind }: Pick<NewProviderOption, "key" | "driverKind">,
): string | null {
  const denial = managedProviderEnableDenial(policy, driverKind) ?? managedInstanceDenial(policy);
  if (denial !== null) return denial;
  return policy !== undefined &&
    key === CHATGPT_KEY &&
    managedInstanceLocks(policy, driverKind)?.configKeys.has("setupMode")
    ? msg("Managed by {organization}.", { organization: policy.organization })
    : null;
}

/** Set when the policy owns the instance, or every instance when no ID is given. */
const managedInstanceDenial = (policy: ManagedPolicySummary | undefined, instanceId = "") =>
  policy !== undefined && isManagedSettingPath(policy, `providerInstances.${instanceId}`)
    ? msg("Managed by {organization}.", { organization: policy.organization })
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

/** An instance as it was sent, to tell later whether it arrived. */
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

/** Whether an environment holds the instance as it was sent. It never sends a secret's value back. */
function holdsSentProvider(
  held: ProviderInstanceConfig | undefined,
  sent: ProviderInstanceConfig,
): boolean {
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
 * counts as saved once it reports the instance as it was sent.
 */
function newProviderTargets(
  environments: ReadonlyArray<ProvidersEnvironment>,
  option: Pick<NewProviderOption, "key" | "driverKind">,
  choice: NewProviderChoice,
) {
  const { attempt } = choice;
  const targetsWith = (lock: (environment: ProvidersEnvironment) => string | null) =>
    environmentFormTargets({
      environments,
      choice,
      landed: (attempt?.outcome.failed ?? []).flatMap(
        ({ environment: { environmentId }, refused }) => {
          // Nothing was sent there, so what it holds is another account, whose secret may differ.
          if (refused === true && !choice.doubted.has(environmentId)) return [];
          const now = environments.find((entry) => entry.environmentId === environmentId);
          const { instanceId, instance } = attempt!.draft;
          return holdsSentProvider(now?.config?.settings.providerInstances[instanceId], instance)
            ? [environmentId]
            : [];
        },
      ),
      ready: isReady,
      lock,
      lists: () => true,
    });
  let targets = targetsWith((environment) => newProviderLock(environment, option));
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
        ? newProviderLock(environment, option)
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
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> {
  return writeToEnvironments(environments, async ({ environmentId, config }) => {
    const denial = managedInstanceDenial(config?.managedPolicy, instanceId);
    if (denial !== null) return { refused: denial };
    if (currentInstances(environmentId)?.[instanceId] !== undefined) {
      return { refused: msg("An instance named ''{id}'' already exists.", { id: instanceId }) };
    }
    return create(environmentId, { operation: "create", instanceId, instance });
  });
}

const providerName = (driver: ProviderDriverKind) =>
  providerClients.get(driver)?.label ?? String(driver);

/** Where the provider is known to be missing, and where nothing has looked yet. */
function missingProviderPrograms(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: Pick<NewProviderDraft, "driver" | "config" | "chatGptId">,
) {
  if (draft.chatGptId !== undefined || hasOwnProgram(draft.config)) {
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
): string | null {
  const provider = providerName(draft.driver);
  const { missing, installable, unchecked } = missingProviderPrograms(environments, draft);
  if (missing.length > 0) {
    const labels = missing.map(({ label }) => label).join(", ");
    if (environments.length === 1) {
      return installable
        ? msg("{provider} isn't installed. You can install it when you sign in.", { provider })
        : msg("{provider} isn't installed. You can add it now, and it works once it is.", {
            provider,
          });
    }
    return installable
      ? msg(
          "{provider} isn't installed on {environments}. You can install it there when you sign in.",
          { provider, environments: labels },
        )
      : msg(
          "{provider} isn't installed on {environments}. You can add it now, and it works there once it is.",
          { provider, environments: labels },
        );
  }
  return unchecked
    ? msg("AgentVela checks whether {provider} is installed once you add it.", { provider })
    : null;
}

/**
 * Describes a draft as if it were added, for the forms of an instance's own page. A field pinned on
 * any of the environments is locked: they all get the same instance.
 */
function describeNewProvider(
  environments: ReadonlyArray<ProvidersEnvironment>,
  draft: NewProviderDraft,
  resolve: MFunctionType = mFallback,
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

export const MULTIPLE_ACCOUNTS_FAQ_URL =
  "https://github.com/redwolf2019/AgentVela/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider";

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

interface NewProviderEntry {
  readonly draft: NewProviderDraft;
  /** The provider's own text settings as typed, valid or not. */
  readonly texts: ProviderInstanceDraft;
  /** Whether the user typed a name. Until then it follows what the environments have. */
  readonly named: boolean;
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
  resolve: MFunctionType = mFallback,
): NewProviderForm {
  const { key } = option;
  // A save on its way belongs to the provider it was started for.
  if (form.option?.key === key || form.choice.saving.size > 0) return form;
  return {
    option,
    drafts: {
      ...form.drafts,
      [key]: form.drafts[key] ?? {
        draft: newProviderDraft(option, uuid, resolve),
        texts: EMPTY_PROVIDER_DRAFT,
        named: false,
        secrets: {},
      },
    },
    choice: environmentFormChoice([...form.choice.picked]),
    attempted: false,
  };
}

const withoutReferences = (entry: NewProviderEntry): NewProviderEntry => ({
  ...entry,
  secrets: Object.fromEntries(
    Object.entries(entry.secrets).filter(([, { sourceId }]) => sourceId === null),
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
  patch: Partial<Omit<NewProviderDraft, "driver">>,
): NewProviderForm =>
  updateEntry(form, ({ draft, named }) => ({
    draft: { ...draft, ...patch },
    named: named || patch.label !== undefined,
  }));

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

/** Keeps a secret as typed, valid or not, so leaving its page loses nothing. */
export const updateNewProviderSecret = (
  form: NewProviderForm,
  id: string,
  secret: SecretSettingDraft,
): NewProviderForm =>
  updateEntry(form, ({ secrets }) => ({ secrets: { ...secrets, [id]: secret } }));

/** Where a secret can come from. A reference names one environment's own, so several take none. */
function newProviderSources(
  picked: ReadonlyArray<ProvidersEnvironment>,
  setting: ProviderSecretSetting,
  resolve: MFunctionType,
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
    ({ draft, texts, named, secrets }) =>
      named ||
      draft.accentColor !== "" ||
      draft.instanceIdOverride !== null ||
      draft.config !== undefined ||
      hasProviderDraft(texts) ||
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
  resolve: MFunctionType,
): { readonly title: string; readonly message: string } | null =>
  outcome.failed.length === 0
    ? null
    : {
        title: resolve(msg("Could not add {provider}", { provider: title })),
        message: outcome.failed
          .map(({ environment, reason }) => `${environment.label}: ${reason(resolve)}`)
          .join("\n"),
      };

export type NewProviderProblem = "name" | "id" | ProviderTextId;

/**
 * The provider's own name is ignored for another account, which then goes by its ID. So the form
 * asks for one that the lists show as it is.
 */
function newProviderNameProblem(
  { driver, label, chatGptId }: Pick<NewProviderDraft, "driver" | "label" | "chatGptId">,
  instanceId: ProviderInstanceId,
  resolve: MFunctionType,
): string | null {
  const name = label.trim();
  if (instanceId === defaultInstanceIdForDriver(driver)) return null;
  if (name === "") return resolve(msg("Enter a name for this account."));
  // A ChatGPT account's name is added to "ChatGPT", so any will do.
  if (chatGptId !== undefined) return null;
  return resolveProviderInstanceDisplayName({ instanceId, driver, displayName: name }) === name
    ? null
    : resolve(
        msg(
          "AgentVela uses the name {name} for the provider itself. Choose another one for this account.",
          { name },
        ),
      );
}

/** Puts the typed secrets into the draft, and tells which ones can't be saved as they are. */
function applySecrets(
  draft: NewProviderDraft,
  secrets: NewProviderEntry["secrets"],
  describe: (draft: NewProviderDraft) => ProviderInstanceDescription | undefined,
  picked: ReadonlyArray<ProvidersEnvironment>,
  resolve: MFunctionType,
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

/** One of the new provider's secrets, for its own page: as typed, and what is wrong with it. */
export function newProviderSecret(
  { secretForms, secrets, picked, targets }: NewProviderView,
  id: string,
  resolve: MFunctionType = mFallback,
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
  resolve: MFunctionType = mFallback,
) {
  const { option } = form;
  const entry = option === null ? undefined : form.drafts[option.key];
  if (option === null || entry === undefined) return null;
  const { driver } = entry.draft;
  const chatGpt = entry.draft.chatGptId !== undefined;
  const targets = newProviderTargets(environments, option, form.choice);
  const { attempt } = form.choice;
  const picked = targets.listed.flatMap((item) => (item.picked ? [item.environment] : []));
  const ready = picked.filter(isReady);
  // Once an environment has it, or may, the others get the very same one.
  const sentBefore = targets.fixed && attempt !== null ? attempt.draft : null;
  const shown = sentBefore === null ? entry : sentEntry(sentBefore, chatGpt);
  const { texts, secrets } = shown;
  const taken = takenProviderInstanceIds(...ready.map(({ config }) => config.settings));
  // Only the provider's first account goes by the provider's own name.
  const needsName = !chatGpt && taken.has(defaultInstanceIdForDriver(driver));
  const draft: NewProviderDraft = {
    ...shown.draft,
    label: shown.named || !needsName ? shown.draft.label : "",
  };
  const describe = (edited: NewProviderDraft) =>
    // An environment that is away doesn't take the details with it.
    describeNewProvider(ready.length > 0 ? ready : environments.filter(isReady), edited, resolve);
  const secretForms = describe(draft);
  const { withSecrets, secretProblems } = applySecrets(draft, secrets, describe, picked, resolve);
  const description = describe(withSecrets);
  const instanceId =
    sentBefore?.instanceId ?? draft.chatGptId ?? newProviderInstanceId(draft, taken);
  const idProblem =
    sentBefore === null ? newProviderInstanceIdProblem(instanceId, taken, resolve) : null;
  const nameProblem =
    sentBefore === null && idProblem === null
      ? newProviderNameProblem(draft, ProviderInstanceId.make(instanceId), resolve)
      : null;
  const badColor =
    draft.accentColor.trim() !== "" &&
    normalizeProviderAccentColor(draft.accentColor) === undefined;
  const problems: ReadonlyArray<NewProviderProblem> =
    sentBefore !== null || description === undefined
      ? []
      : [
          ...(nameProblem === null ? [] : (["name"] as const)),
          ...(badColor ? (["accentColor"] as const) : []),
          ...(idProblem === null ? [] : (["id"] as const)),
          ...providerDraftProblems(texts, description),
          ...secretProblems,
        ];
  const sent: SentProvider | null =
    sentBefore ??
    (description === undefined || problems.length > 0
      ? null
      : {
          instanceId: ProviderInstanceId.make(instanceId),
          instance: applyProviderDraft(texts, description),
        });
  return {
    option,
    title: option.label,
    /** Such as "Codex", which a ChatGPT account runs on. */
    provider: providerName(draft.driver),
    /** Takes a name and nothing else. */
    chatGpt,
    draft,
    /** Whether the provider has an account there, so that a name of its own is needed. */
    needsName,
    nameProblem,
    texts,
    secrets,
    /** The settings before any secret was typed, which the secrets' own pages start from. */
    secretForms,
    targets,
    /** Whether the user picks environments at all. */
    several: environments.length > 1,
    picked,
    description,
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
    const step = newProviderSignIn(environment, sent);
    return step.kind === "account" && step.provider.auth.status !== "authenticated";
  });

export type NewProviderView = NonNullable<ReturnType<typeof newProviderView>>;

/** An environment's row while choosing: why it can't be picked, or that the program is missing. */
export function newProviderEnvironmentNote(
  { provider, draft }: Pick<NewProviderView, "provider" | "draft">,
  { environment, saved, blocked }: FormEnvironment<ProvidersEnvironment>,
): string | null {
  if (saved) return msg("Saved", { $context: "an environment a form was saved on" });
  if (blocked !== null) return blocked;
  return missingProviderPrograms([environment], draft).missing.length > 0
    ? msg("{provider} isn't installed", { provider })
    : null;
}

/**
 * What the sign-in step shows for an environment the provider was just added to: its account, or how
 * it is doing when AgentVela can't sign it in.
 */
export function newProviderSignIn(
  { providers }: Pick<ProvidersEnvironment, "providers">,
  { instanceId }: SentProvider,
  resolve: MFunctionType = mFallback,
):
  | { readonly kind: "account"; readonly provider: ServerProvider }
  | { readonly kind: "status"; readonly title: string; readonly detail: string | null } {
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider !== undefined && canManageProviderAccount(provider)) {
    return { kind: "account", provider };
  }
  const { headline, detail } = getProviderSummary(provider, resolve);
  return { kind: "status", title: headline, detail };
}
