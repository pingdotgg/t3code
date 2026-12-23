import type { AcpRegistrySearchAgent } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderInstanceMutation,
} from "@t3tools/contracts/providerInstance";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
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
import { providerClients } from "./providerClients.ts";
import {
  applyProviderDraft,
  EMPTY_PROVIDER_DRAFT,
  providerDraftProblems,
  type ProviderArgumentRow,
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
} from "./providerInstanceSettings.ts";
import { providerSecretSettings } from "./providerSecretForms.ts";
import { getProviderSummary } from "./providerStatus.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";
import { settingSecretSources } from "./secretRequest.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import {
  isProviderCheckPending,
  normalizeProviderAccentColor,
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

export const newChatGptAccountId = (uuid: string) => ProviderInstanceId.make(`codex_${uuid}`);

export const newChatGptAccount = (name: string): ProviderInstanceConfig => ({
  driver: CODEX_DRIVER,
  displayName: `ChatGPT - ${name.trim()}`,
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
  const denial = managedProviderEnableDenial(policy, driverKind);
  if (denial !== undefined) return denial;
  return policy !== undefined &&
    key === CHATGPT_KEY &&
    managedInstanceLocks(policy, driverKind)?.configKeys.has("setupMode")
    ? msg`Managed by ${{ organization: policy.organization }}.`
    : null;
}

/** Why a provider can't be added on a connected environment, or null when it can. */
function newProviderLock(
  environment: ProvidersEnvironment,
  option: Pick<NewProviderOption, "key" | "driverKind">,
  agent: AcpRegistrySearchAgent | undefined,
) {
  if (!environment.canManage) {
    return msg("This session can view providers but can't change their settings.");
  }
  const instances = environment.config?.settings.providerInstances ?? {};
  if (agent !== undefined && isConfiguredAcpRegistryAgent(instances, agent.id)) {
    return msg("Already added");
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

/**
 * The environments Add provider lists, and the ones its next save goes to. One whose reply was lost
 * counts as saved once it reports the instance: its ID was free when it was sent.
 */
function newProviderTargets(
  environments: ReadonlyArray<ProvidersEnvironment>,
  option: Pick<NewProviderOption, "key" | "driverKind">,
  agent: AcpRegistrySearchAgent | undefined,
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
    lock: (environment) => newProviderLock(environment, option, agent),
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
  /** Downloads an ACP agent there, which has to work before the agent is added. */
  prepare: (
    environmentId: EnvironmentId,
    agentId: string,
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
    const agentId = acpAgentToPrepare(instance);
    if (agentId !== null) {
      const prepared = await prepare(environmentId, agentId);
      if (prepared._tag === "Failure") return prepared;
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
 * any of the environments is locked: they all get the same instance.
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

interface NewProviderEntry {
  readonly draft: NewProviderDraft;
  /** The provider's own text settings as typed, valid or not. */
  readonly texts: ProviderInstanceDraft;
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
  if (form.option?.key === key) return form;
  return {
    option,
    drafts: {
      ...form.drafts,
      [key]: form.drafts[key] ?? {
        draft: newProviderDraft(option, uuid, resolve),
        texts: EMPTY_PROVIDER_DRAFT,
      },
    },
    choice: environmentFormChoice([...form.choice.picked]),
    attempted: false,
  };
}

/** Picks the registry agent to add. Another one starts over, with its own name. */
export const chooseAcpAgent = (
  form: NewProviderForm,
  agent: AcpRegistrySearchAgent,
): NewProviderForm =>
  updateEntry({ ...form, attempted: false }, ({ draft }) =>
    draft.agent?.id === agent.id
      ? {}
      : {
          draft: {
            driver: draft.driver,
            agent,
            label: agent.name,
            accentColor: "",
            instanceIdOverride: null,
            config: acpRegistryAgentConfig(agent),
          },
          texts: EMPTY_PROVIDER_DRAFT,
        },
  );

const withoutReferences = ({ draft, texts }: NewProviderEntry): NewProviderEntry => ({
  draft: {
    ...draft,
    environment: draft.environment?.filter(({ value }) => !isSecretReference(value)),
    config:
      draft.config &&
      Object.fromEntries(
        Object.entries(draft.config).filter(([, value]) => !isSecretReference(value)),
      ),
  },
  texts,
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
): NewProviderForm => updateEntry(form, ({ draft }) => ({ draft: { ...draft, ...patch } }));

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
  { config, environment }: ProviderInstanceConfig,
): NewProviderForm =>
  updateNewProvider(form, { config: config as Record<string, unknown> | undefined, environment });

export const updateNewProviderArguments = (
  form: NewProviderForm,
  instance: ProviderInstanceConfig,
  rows: ReadonlyArray<ProviderArgumentRow>,
): NewProviderForm =>
  updateEntry(form, ({ texts }) => ({ texts: withProviderDraftArguments(texts, instance, rows) }));

const ACP_AGENT_ID = /^[a-z0-9][a-z0-9._-]*$/;

/** What an agent entered by hand still lacks: its registry ID, or the command it runs. */
function acpManualProblems({ config }: ProviderInstanceConfig): ReadonlyArray<ProviderTextId> {
  if (readProviderConfigText(config, "source") === "local") {
    return readProviderConfigText(config, "commandPath") === null ? ["config.commandPath"] : [];
  }
  const agentId = readProviderConfigText(config, "agentId");
  return agentId !== null && ACP_AGENT_ID.test(agentId) ? [] : ["config.agentId"];
}

/** One of the new provider's secrets, for its own page, with where its value can come from. */
export function newProviderSecret(
  { description, picked, targets }: NewProviderView,
  id: string,
  resolve: M = mSource,
) {
  const setting =
    description === undefined || targets.fixed
      ? undefined
      : providerSecretSettings(description).find((entry) => entry.id === id);
  if (setting === undefined) return null;
  return {
    setting,
    sources: setting.acceptsReference ? newProviderSources(picked, setting.saved, resolve) : [],
  };
}

/** Where a secret can come from. A reference names one environment's own, so several take none. */
export function newProviderSources(
  picked: NewProviderView["picked"],
  saved: Parameters<typeof settingSecretSources>[1],
  resolve: M = mSource,
) {
  const config = picked.length === 1 ? picked[0]!.config : null;
  return config === null ? [] : settingSecretSources(config, saved, resolve);
}

export type NewProviderProblem = "name" | "id" | ProviderTextId;

/** What the form's pages show, from the environments as they are now. */
export function newProviderView(
  form: NewProviderForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
) {
  const { option } = form;
  const entry = option === null ? undefined : form.drafts[option.key];
  if (option === null || entry === undefined) return null;
  const { draft, texts } = entry;
  const chatGpt = draft.chatGptId !== undefined;
  const targets = newProviderTargets(environments, option, draft.agent, form.choice);
  const { attempt } = form.choice;
  const picked = targets.listed.flatMap((item) => (item.picked ? [item.environment] : []));
  const ready = picked.filter(isReady);
  // An environment that is away doesn't take the details with it.
  const description = describeNewProvider(
    ready.length > 0 ? ready : environments.filter(isReady),
    draft,
    resolve,
  );
  // Once an environment has it, or may, the others get the very same one.
  const sentBefore = targets.fixed && attempt !== null ? attempt.draft : null;
  const taken = takenProviderInstanceIds(...ready.map(({ config }) => config.settings));
  const instanceId =
    sentBefore?.instanceId ?? draft.chatGptId ?? newProviderInstanceId(draft, taken);
  const idProblem =
    sentBefore === null ? newProviderInstanceIdProblem(instanceId, taken, resolve) : null;
  const edited = description === undefined ? null : applyProviderDraft(texts, description);
  const badColor =
    draft.accentColor.trim() !== "" &&
    normalizeProviderAccentColor(draft.accentColor) === undefined;
  const problems: ReadonlyArray<NewProviderProblem> =
    sentBefore !== null || description === undefined
      ? []
      : [
          ...(chatGpt && draft.label.trim() === "" ? (["name"] as const) : []),
          ...(badColor ? (["accentColor"] as const) : []),
          ...(idProblem === null ? [] : (["id"] as const)),
          ...providerDraftProblems(texts, description),
          ...(option.key === ACP_MANUAL_KEY && edited !== null ? acpManualProblems(edited) : []),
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
    agent: draft.agent,
    title: draft.agent?.name ?? resolve(option.label),
    /** The provider's own settings, which a searched agent and a ChatGPT account come with. */
    hasOwnSettings: !chatGpt && option.key !== ACP_AGENT_KEY,
    /** A command takes its variables with it. Any other provider gets them on its own page. */
    takesVariables: description?.hasCommandArguments === true,
    /** Adding it downloads the agent first, which can take minutes. */
    downloads: edited !== null && acpAgentToPrepare(edited) !== null,
    draft,
    texts,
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
 * What the sign-in step shows for an environment the provider was just added to: its account, or how it is doing when T3 Code can't sign it in.
 */
export function newProviderSignIn(
  { providers }: Pick<ProvidersEnvironment, "providers">,
  { instanceId }: SentProvider,
  resolve: M = mSource,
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
