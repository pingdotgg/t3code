import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EasDeviceHostConfig, SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  type SecretProviderConfig,
  SecretProviderKind,
  SecretProviderLabel,
  type ServerSettings,
  type ServerSettingsPatch,
  TextGeneratorConfig,
  UsageLimitSourceConfig,
} from "@t3tools/contracts/settings";
import {
  isSecretReference,
  secretReferencesInSettings,
} from "@t3tools/contracts/settingsSecretValue";
import { CLOUD_SPEECH_LABELS, CloudSpeechProvider } from "@t3tools/contracts/speech";
import {
  type OnePasswordAccount,
  OnePasswordSecretProviderConfig,
} from "@t3tools/secret-provider-onepassword/shared/definition";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import {
  environmentFormChoice,
  type EnvironmentFormChoice,
  environmentFormTargets,
  type FormEnvironment,
  settleFormSave,
  startFormSave,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixRow,
  type MatrixState,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { getProviderClient } from "./providerClients.ts";
import {
  deriveProviderSettingsFields,
  type SettingsFormDefinition,
} from "./providerSettingsForm.ts";
import { type ProvidersEnvironment, providerSettingLock } from "./providersMatrix.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import type { AtomCommandResult } from "./state/runtime.ts";
import { applyPendingScopedWrites } from "./state/scopedSettingsWriter.ts";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeOnePasswordConfig = Schema.decodeUnknownOption(OnePasswordSecretProviderConfig);

type ClassifiedSecretProvider =
  | { readonly kind: "one_password"; readonly account: OnePasswordAccount }
  | { readonly kind: "unsupported" };

/** Unknown kinds and configs that no longer decode are shown read-only; removal stays available. */
export function classifySecretProvider(provider: SecretProviderConfig): ClassifiedSecretProvider {
  if (provider.kind !== "one_password") return { kind: "unsupported" };
  const decoded = decodeOnePasswordConfig(provider.config);
  return decoded._tag === "Some"
    ? { kind: "one_password", account: decoded.value.account }
    : { kind: "unsupported" };
}

/** Stable and readable in settings.json, so re-adding a provider under the same name restores its variables. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return Option.getOrNull(decodeSecretProviderId(slug));
}

/** Names with no Latin letter or digit (Cyrillic, CJK) have no slug, so they take the first free generic id. */
function fallbackSecretProviderId(existingIds: ReadonlySet<string>): SecretProviderId {
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? "one-password" : `one-password-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

export interface SecretProviderDraft {
  readonly name: string;
  readonly account: string;
}

export function draftFromSecretProvider(provider: SecretProviderConfig): SecretProviderDraft {
  const classified = classifySecretProvider(provider);
  return {
    name: provider.label,
    account: classified.kind === "one_password" ? classified.account : "",
  };
}

type SecretProviderTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId };

type SecretProviderDraftIssues = {
  readonly [Field in keyof SecretProviderDraft]?: string;
};

function decodeField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  emptyMessage: string,
): Result.Result<S["Type"], string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.fail(emptyMessage);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function secretProviderFromDraft(
  draft: SecretProviderDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  resolve: M = mSource,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  SecretProviderDraftIssues
> {
  const label = decodeField(SecretProviderLabel, draft.name, resolve(msg("Enter a name.")));
  const account = decodeField(
    OnePasswordSecretProviderConfig.fields.account,
    draft.account,
    resolve(msg("Enter the 1Password account.")),
  );

  let id: SecretProviderId | null = null;
  let nameIssue: string | undefined;
  if (Result.isFailure(label)) {
    nameIssue = label.failure;
  } else if (target.mode === "edit") {
    id = target.id;
  } else {
    id = secretProviderIdFromName(label.success) ?? fallbackSecretProviderId(existingIds);
    if (existingIds.has(id)) nameIssue = resolve(msg("A secret provider with this name exists."));
  }

  if (
    id === null ||
    nameIssue !== undefined ||
    Result.isFailure(label) ||
    Result.isFailure(account)
  ) {
    return Result.fail({
      ...(nameIssue === undefined ? {} : { name: nameIssue }),
      ...(Result.isFailure(account) ? { account: account.failure } : {}),
    });
  }
  return Result.succeed({
    id,
    config: {
      kind: SecretProviderKind.make("one_password"),
      label: label.success,
      config: { account: account.success },
    },
  });
}

type SecretUseSettings = Pick<
  ServerSettings,
  | "providerInstances"
  | "sourceControlHosts"
  | "usageLimitSources"
  | "textGenerators"
  | "easDeviceHosts"
  | "simlockDeviceHosts"
  | "cloudSpeechCredentials"
>;

interface SecretProviderUse {
  readonly id: string;
  readonly label: string;
}

/** What reads from secret provider `providerId`, one readable name per field, in settings order. */
export function secretProviderUses(
  settings: SecretUseSettings,
  providerId: string,
  resolve: M = mSource,
): ReadonlyArray<SecretProviderUse> {
  const uses = (
    definition: SettingsFormDefinition,
    ownerId: string,
    owner: string,
    value: unknown,
  ): ReadonlyArray<SecretProviderUse> => {
    const labels = new Map(
      deriveProviderSettingsFields(definition, undefined, resolve).map(
        (field) => [field.key, field.label] as const,
      ),
    );
    return secretReferencesInSettings(definition.settingsSchema, value).flatMap(
      ({ field, key, reference }) =>
        reference.provider === providerId
          ? [
              {
                id: `${ownerId}:${field}:${key ?? ""}`,
                label: `${owner} · ${key ?? labels.get(field) ?? field}`,
              },
            ]
          : [],
    );
  };

  return [
    ...Object.entries(settings.providerInstances).flatMap(([instanceId, instance]) => {
      const client = getProviderClient(instance.driver);
      const owner = instance.displayName ?? client?.label ?? instanceId;
      return [
        ...(client ? uses(client, `provider:${instanceId}`, owner, instance.config) : []),
        ...(instance.environment ?? []).flatMap((variable) =>
          isSecretReference(variable.value) && variable.value.provider === providerId
            ? [
                {
                  id: `provider:${instanceId}:env:${variable.name}`,
                  label: `${owner} · ${variable.name}`,
                },
              ]
            : [],
        ),
      ];
    }),
    ...sourceControlClients.definitions.flatMap((definition) =>
      definition.settings
        ? uses(
            { settingsSchema: definition.settings },
            `source-control:${definition.kind}`,
            definition.label,
            settings.sourceControlHosts[definition.kind],
          )
        : [],
    ),
    ...Object.entries(settings.usageLimitSources).flatMap(([id, source]) =>
      uses(
        { settingsSchema: UsageLimitSourceConfig },
        `usage-limit:${id}`,
        source.label ?? source.url,
        source,
      ),
    ),
    ...Object.entries(settings.textGenerators).flatMap(([id, generator]) =>
      uses(
        { settingsSchema: TextGeneratorConfig },
        `text-generator:${id}`,
        generator.label ?? generator.baseUrl,
        generator,
      ),
    ),
    ...settings.easDeviceHosts.flatMap((host) =>
      uses({ settingsSchema: EasDeviceHostConfig }, `eas:${host.id}`, host.label, host),
    ),
    ...settings.simlockDeviceHosts.flatMap((host) =>
      uses({ settingsSchema: SimlockDeviceHostConfig }, `simlock:${host.id}`, host.label, host),
    ),
    ...CloudSpeechProvider.literals.flatMap((provider) => {
      const credential = settings.cloudSpeechCredentials[provider];
      return isSecretReference(credential) && credential.provider === providerId
        ? [
            {
              id: `voice:${provider}`,
              label: resolve(msg`Voice · ${{ provider: CLOUD_SPEECH_LABELS[provider] }}`),
            },
          ]
        : [];
    }),
  ];
}

/** Whether the server reads secret providers at all; Settings lists the page only then. */
export const hasSecretProviders = (
  config: Pick<ServerConfig, "featureFlags"> | null | undefined,
): boolean => config?.featureFlags?.secretProviders === true;

export interface SecretProviderRow extends MatrixRow {
  readonly id: SecretProviderId;
  readonly config: SecretProviderConfig;
  readonly entries: ReadonlyArray<{
    readonly environment: ProvidersEnvironment;
    readonly config: SecretProviderConfig;
  }>;
  /** Its kind when this app can't edit it, which leaves removing it. */
  readonly unsupported: string | null;
  /** The environments read from different accounts under this name. */
  readonly accountsDiffer: boolean;
}

const isUnsupported = (config: SecretProviderConfig | undefined) =>
  config !== undefined && classifySecretProvider(config).kind === "unsupported";

const configuredProviders = ({ config }: ProvidersEnvironment) =>
  config?.settings.secretProviders ?? {};

/** The environments that can have secret providers, or can't say while they are offline. */
export const secretProviderEnvironments = (environments: ReadonlyArray<ProvidersEnvironment>) =>
  environments.filter(({ config }) => config === null || hasSecretProviders(config));

/** Every secret provider once, matched across environments by the id its references name. */
export function secretProviderRows(
  environments: ReadonlyArray<ProvidersEnvironment>,
): ReadonlyArray<SecretProviderRow> {
  const entries = new Map<SecretProviderId, SecretProviderRow["entries"][number][]>();
  for (const environment of environments) {
    const configured = Object.entries(configuredProviders(environment));
    for (const [id, config] of configured as Array<[SecretProviderId, SecretProviderConfig]>) {
      const list = entries.get(id) ?? [];
      list.push({ environment, config });
      entries.set(id, list);
    }
  }
  return [...entries]
    .map(([id, list]): SecretProviderRow => {
      const { config } = list[0]!;
      const classified = classifySecretProvider(config);
      const { account } = draftFromSecretProvider(config);
      return {
        key: id,
        id,
        name: config.label,
        config,
        entries: list,
        unsupported: classified.kind === "unsupported" ? config.kind : null,
        accountsDiffer: list.some(
          (entry) => draftFromSecretProvider(entry.config).account !== account,
        ),
        states: new Map<EnvironmentId, MatrixState>(
          environments.flatMap((environment): Array<[EnvironmentId, MatrixState]> =>
            list.some((entry) => entry.environment === environment)
              ? [[environment.environmentId, { kind: "on", text: msg("Added") }]]
              : environment.config === null
                ? [[environment.environmentId, { kind: "unknown", failed: false }]]
                : [],
          ),
        ),
        added: new Set(list.map(({ environment }) => environment.environmentId)),
        ...(environments.length === 1 && account !== "" ? { count: account } : {}),
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** Why this session can't change an environment's secret providers, or null. */
export const secretProviderLock = (environment: ProvidersEnvironment): string | Msg | null =>
  environment.config?.secretProviderSettings === true
    ? providerSettingLock(environment, "secretProviders")
    : msg("Update T3 Code there first.");

export const sameSecretProviderDraft = (left: SecretProviderDraft, right: SecretProviderDraft) =>
  left.name.trim() === right.name.trim() && left.account.trim() === right.account.trim();

type FormChoice = EnvironmentFormChoice<ProvidersEnvironment, SecretProviderDraft>;

export interface SecretProviderForm {
  /** As it was when the form opened, since a save changes the settings under it. Null adds one. */
  readonly row: SecretProviderRow | null;
  readonly opened: { readonly draft: SecretProviderDraft; readonly picked: FormChoice["picked"] };
  readonly draft: SecretProviderDraft;
  readonly choice: FormChoice;
  /** The id an earlier try of this draft used, so a retry never picks another one. */
  readonly sentId: SecretProviderId | null;
  readonly attempted: boolean;
}

export function secretProviderForm(
  environments: ReadonlyArray<ProvidersEnvironment>,
  row: SecretProviderRow | null,
): SecretProviderForm {
  const draft = row === null ? { name: "", account: "" } : draftFromSecretProvider(row.config);
  const choice: FormChoice = environmentFormChoice(
    row === null
      ? environments.flatMap((environment) =>
          secretProviderLock(environment) === null ? [environment.environmentId] : [],
        )
      : [...row.added],
  );
  const opened = { draft, picked: choice.picked };
  return { row, opened, draft, choice, sentId: null, attempted: false };
}

export const hasSecretProviderInput = ({ opened, draft, choice }: SecretProviderForm): boolean =>
  !sameSecretProviderDraft(draft, opened.draft) ||
  choice.picked.size !== opened.picked.size ||
  [...choice.picked].some((id) => !opened.picked.has(id));

export const toggleSecretProviderEnvironment = (
  form: SecretProviderForm,
  environmentId: EnvironmentId,
): SecretProviderForm => ({ ...form, choice: toggleFormEnvironment(form.choice, environmentId) });

/** The environments a form lists, what its next save sends, and what stops it. */
export function secretProviderView(
  { row, draft, choice, sentId }: SecretProviderForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
) {
  const { attempt } = choice;
  const retried = attempt !== null && sameSecretProviderDraft(draft, attempt.draft);
  const sent = retried ? attempt.outcome.failed : [];
  const fixedId = row?.id ?? (retried ? sentId : null);
  const configOf = (environment: ProvidersEnvironment) =>
    fixedId === null ? undefined : configuredProviders(environment)[fixedId];
  const hasDraft = (config: SecretProviderConfig | undefined) =>
    config !== undefined && sameSecretProviderDraft(draftFromSecretProvider(config), draft);
  // The connection can drop after a write lands, so an environment that has the draft is saved.
  const landed = sent.flatMap(({ environment: { environmentId } }) => {
    const now = environments.find((entry) => entry.environmentId === environmentId);
    return now !== undefined && hasDraft(configOf(now)) ? [environmentId] : [];
  });
  const targets = environmentFormTargets({
    environments,
    choice,
    landed,
    ready: ({ config }) => config !== null,
    lock: (environment) =>
      secretProviderLock(environment) ??
      (isUnsupported(configOf(environment)) ? msg("This app can't edit it there.") : null),
    lists: ({ environmentId }, { usable, doubted }) =>
      row === null || usable || doubted || choice.picked.has(environmentId),
  });
  const taken =
    row === null &&
    targets.chosen.some((environment) => {
      const config = configOf(environment);
      return config !== undefined && !hasDraft(config);
    });
  const existing = new Set(
    targets.chosen.flatMap((environment) => Object.keys(configuredProviders(environment))),
  );
  const result =
    fixedId === null || taken
      ? secretProviderFromDraft(draft, existing, { mode: "add" }, resolve)
      : secretProviderFromDraft(draft, existing, { mode: "edit", id: fixedId }, resolve);
  return { targets, result };
}

/** What a form's row says under an environment: why it is left out, or its own account. */
export const secretProviderEnvironmentNote = (
  { row }: SecretProviderForm,
  { environment, blocked }: FormEnvironment<ProvidersEnvironment>,
): string | Msg | null => {
  if (blocked !== null || row === null || !row.accountsDiffer) return blocked;
  const entry = row.entries.find(
    ({ environment: { environmentId } }) => environmentId === environment.environmentId,
  );
  return (entry && draftFromSecretProvider(entry.config).account) || null;
};

type SaveSettings = (
  environmentId: EnvironmentId,
  patch: ServerSettingsPatch,
) => Promise<AtomCommandResult<unknown, unknown>>;

/** Adds, replaces or, with null, removes a secret provider on each environment. */
const writeSecretProvider = (
  environments: ReadonlyArray<ProvidersEnvironment>,
  id: SecretProviderId,
  config: SecretProviderConfig | null,
  save: SaveSettings,
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> =>
  writeToEnvironments(environments, ({ environmentId }) =>
    save(environmentId, { secretProviders: { [id]: config } }),
  );

/** Saves the form wherever it is chosen and not saved yet, recording how that goes in the form. */
export async function saveSecretProvider(input: {
  readonly form: SecretProviderForm;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly update: (change: (form: SecretProviderForm) => SecretProviderForm) => void;
  readonly save: SaveSettings;
}): Promise<{
  /** Every chosen environment has it, so the form can close. */
  readonly done: boolean;
  /** Null when nothing was sent. */
  readonly outcome: EnvironmentWriteOutcome<ProvidersEnvironment> | null;
}> {
  const { form, update } = input;
  const { targets, result } = secretProviderView(form, input.environments);
  if (targets.complete) return { done: true, outcome: null };
  update((now) => ({ ...now, attempted: true }));
  if (targets.chosen.length === 0 || Result.isFailure(result)) {
    return { done: false, outcome: null };
  }
  const { id, config } = result.success;
  update((now) => ({ ...now, sentId: id, choice: startFormSave(now.choice, targets.chosen) }));
  const outcome = await writeSecretProvider(targets.chosen, id, config, input.save);
  update((now) => ({
    ...now,
    choice: settleFormSave(
      now.choice,
      form.draft,
      targets.reached,
      outcome,
      sameSecretProviderDraft,
    ),
  }));
  return { done: outcome.failed.length === 0 && targets.waiting.length === 0, outcome };
}

export const removeSecretProvider = (
  row: SecretProviderRow,
  from: ReadonlyArray<ProvidersEnvironment>,
  save: SaveSettings,
) => writeSecretProvider(from, row.id, null, save);

/** The environments with every unfinished save of theirs already in them, for the list. */
export function withPendingSecretProviders(
  environments: ReadonlyArray<ProvidersEnvironment>,
  writes: Parameters<typeof applyPendingScopedWrites>[1],
): ReadonlyArray<ProvidersEnvironment> {
  if (writes.length === 0) return environments;
  return applyPendingScopedWrites(
    environments.map((environment) => ({
      ...environment,
      connection: { phase: environment.online ? ("connected" as const) : ("offline" as const) },
      serverConfig: environment.config,
    })),
    writes,
  ).map(({ connection: _connection, serverConfig, ...environment }) => ({
    ...environment,
    config: serverConfig,
  }));
}

/** Where it can be removed, and which environments keep it. */
export function secretProviderRemoval(
  row: SecretProviderRow,
  environments: ReadonlyArray<ProvidersEnvironment>,
): { readonly from: ReadonlyArray<ProvidersEnvironment>; readonly note: string | Msg | null } {
  const having = environments.filter(
    (environment) => configuredProviders(environment)[row.id] !== undefined,
  );
  const from = having.filter((environment) => secretProviderLock(environment) === null);
  const kept = having.filter((environment) => !from.includes(environment));
  return {
    from,
    note:
      kept.length === 0
        ? null
        : kept.length === 1
          ? msg`Can't change ${{ environment: kept[0]!.label }}`
          : msg`Can't change ${{ count: kept.length }} environments`,
  };
}

/** What removing it unsets, in one line. */
export function secretProviderRemovalText(
  row: SecretProviderRow,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M,
): string {
  const labels = new Set(
    environments.flatMap(({ config }) =>
      config === null
        ? []
        : secretProviderUses(config.settings, row.id, resolve).map(({ label }) => label),
    ),
  );
  const [first] = labels;
  if (first === undefined) {
    return resolve(msg("No setting reads from it. The secrets themselves are untouched."));
  }
  const more = labels.size - 1;
  return more === 0
    ? resolve(msg`${{ setting: first }} will be unset. The secrets themselves are untouched.`)
    : resolve(
        msg`${{ setting: first }} and ${{ count: more }} more will be unset. The secrets themselves are untouched.`,
      );
}

export const secretProviderNote = (row: SecretProviderRow): string | Msg | null =>
  row.unsupported !== null
    ? msg`Unsupported provider (${{ kind: row.unsupported }})`
    : row.accountsDiffer
      ? msg("Different accounts")
      : null;
