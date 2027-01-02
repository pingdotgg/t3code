import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ServerSettings,
  TextGeneratorConfig,
  type TextGeneratorKind,
  type TextGeneratorModel,
  type TextGeneratorUpdate,
} from "@t3tools/contracts/settings";
import { foldSearchText } from "@t3tools/shared/path";
import { parseUrl } from "@t3tools/shared/url";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import {
  type EnvironmentFormChoice,
  environmentFormChoice,
  environmentFormTargets,
  toggleFormEnvironment,
} from "./environmentForm.ts";
import {
  type EnvironmentWriteOutcome,
  type MatrixRow,
  type MatrixState,
  type RefusedWrite,
  sortMatrixRows,
  writeToEnvironments,
} from "./environmentMatrix.ts";
import { errorDisplayMessage } from "./errors/index.ts";
import { providerClients } from "./providerClients.ts";
import { type ProvidersEnvironment, providerSettingLock } from "./providersMatrix.ts";
import {
  isBlankSecretDraft,
  type SecretForUrl,
  secretForUrlOrSaved,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
  settingSecretSources,
} from "./secretRequest.ts";
import type { AtomCommand, AtomCommandResult } from "./state/runtime.ts";

type TextGenerators = ServerSettings["textGenerators"];
const decodeTextGenerator = Schema.decodeUnknownOption(TextGeneratorConfig);

export interface TextGeneratorPreset {
  readonly id: "openai" | "openrouter" | "anthropic" | "custom";
  readonly label: string;
  readonly kind: TextGeneratorKind;
  /** Empty for a custom server, whose URL the user enters. */
  readonly baseUrl: string;
}

export const TEXT_GENERATOR_PRESETS: ReadonlyArray<TextGeneratorPreset> = [
  { id: "openai", label: "OpenAI", kind: "openaiCompatible", baseUrl: "https://api.openai.com/v1" },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openaiCompatible",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
  },
  {
    id: "custom",
    label: msg("Custom (OpenAI-compatible)"),
    kind: "openaiCompatible",
    baseUrl: "",
  },
];

export function textGeneratorDisplayName(
  config: TextGeneratorConfig,
  resolve: M = mSource,
): string {
  if (config.label) return config.label;
  const preset = TEXT_GENERATOR_PRESETS.find(
    (candidate) => candidate.baseUrl === config.baseUrl && candidate.kind === config.kind,
  );
  if (preset) return resolve(preset.label);
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return config.baseUrl;
  }
}

/**
 * The service a text generator reaches, which picks its picker icon. It stands in for the driver
 * kind in picker entries only, so generators of one service share an icon and get instance badges.
 */
export function textGeneratorBrand(config: Pick<TextGeneratorConfig, "kind" | "baseUrl">) {
  if (config.kind === "anthropic") return ProviderDriverKind.make("anthropic");
  let url: URL | null = null;
  try {
    url = new URL(config.baseUrl);
  } catch {}
  const host = url?.hostname ?? "";
  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
    return ProviderDriverKind.make("openrouter");
  }
  if (host === "api.openai.com") return ProviderDriverKind.make("openai");
  if (url?.port === "11434" || host.includes("ollama")) return ProviderDriverKind.make("ollama");
  return ProviderDriverKind.make("openaiCompatible");
}

/**
 * A new text generator id. Selections name a text generator by the same id as a provider
 * instance, so it must not match a configured instance, a driver's default instance, or
 * another text generator.
 */
export function nextTextGeneratorId(
  base: string,
  settings: Pick<ServerSettings, "providerInstances" | "textGenerators">,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId">>,
): ProviderInstanceId {
  const taken = new Set<string>([
    ...Object.keys(settings.providerInstances),
    ...Object.keys(settings.textGenerators),
    ...providers.map((provider) => provider.instanceId),
    ...providerClients.definitions.map((definition) => definition.driverKind),
  ]);
  let id = base;
  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return ProviderInstanceId.make(id);
}

/** What a list row says under a generator's name. */
export const textGeneratorHost = ({ baseUrl }: Pick<TextGeneratorConfig, "baseUrl">): string =>
  parseUrl(baseUrl)?.host ?? baseUrl;

/** The provider whose logo stands for a generator's service, or null for a server of one's own. */
export function textGeneratorLogo(config: Pick<TextGeneratorConfig, "kind" | "baseUrl">) {
  switch (textGeneratorBrand(config)) {
    case "anthropic":
      return "claudeAgent";
    case "openai":
      return "codex";
    case "openrouter":
      return "openrouter";
    default:
      return null;
  }
}

export interface TextGeneratorCell {
  readonly environment: ProvidersEnvironment;
  readonly id: ProviderInstanceId;
  readonly config: TextGeneratorConfig;
}

/** A model API for short text, once for every environment that has it. */
export interface TextGeneratorRow extends MatrixRow {
  readonly config: TextGeneratorConfig;
  readonly cells: ReadonlyArray<TextGeneratorCell>;
}

export function buildTextGeneratorRows(
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
): ReadonlyArray<TextGeneratorRow> {
  const found = new Map<string, TextGeneratorCell[]>();
  for (const environment of environments) {
    const generators = Object.entries(environment.config?.settings.textGenerators ?? {});
    for (const [id, config] of generators) {
      const key = JSON.stringify([config.kind, config.baseUrl, config.label ?? ""]);
      // One environment can have the same service twice, such as with two keys.
      let copy = 1;
      while (
        found
          .get(`${key}:${copy}`)
          ?.some((cell) => cell.environment.environmentId === environment.environmentId)
      ) {
        copy += 1;
      }
      const cells = found.get(`${key}:${copy}`) ?? [];
      cells.push({ environment, id: ProviderInstanceId.make(id), config });
      found.set(`${key}:${copy}`, cells);
    }
  }
  const unread = environments.flatMap(({ environmentId, online, config }) =>
    online && config === null
      ? [[environmentId, { kind: "unknown", failed: false } satisfies MatrixState] as const]
      : [],
  );
  return sortMatrixRows(
    [...found].map(([key, cells]): TextGeneratorRow => {
      const { config } = cells[0]!;
      return {
        key,
        config,
        cells,
        name: textGeneratorDisplayName(config, resolve),
        states: new Map<EnvironmentId, MatrixState>([
          ...unread,
          ...cells.map(
            (cell) =>
              [
                cell.environment.environmentId,
                { kind: cell.config.enabled ? "on" : "off" },
              ] as const,
          ),
        ]),
        added: new Set(cells.map(({ environment }) => environment.environmentId)),
      };
    }),
  );
}

/** Why a session can't change an environment's generators, in one short line, or null. */
export function textGeneratorLock(environment: ProvidersEnvironment, id = "") {
  const policy = environment.config?.managedPolicy;
  // The server drops text generators under a provider allow-list.
  return policy?.limits?.providers?.allowedDrivers === undefined
    ? providerSettingLock(environment, `textGenerators.${id}`)
    : msg`Managed by ${{ organization: policy.organization }}.`;
}

/**
 * Why a session can't add a generator, change its connection, or list its models, or null. Each of
 * these asks the service for its models, which takes settings access on top of managing providers.
 */
export function textGeneratorConnectionLock(environment: ProvidersEnvironment, id = "") {
  return (
    textGeneratorLock(environment, id) ??
    (environment.canWriteSettings
      ? null
      : msg("This connection lacks permission to change settings on the selected environment."))
  );
}

/** Whether any of these takes a new generator, and what to say when only settings access is missing. */
export function textGeneratorAdding(environments: ReadonlyArray<ProvidersEnvironment>) {
  const manageable = environments.filter((environment) => textGeneratorLock(environment) === null);
  const locks = manageable.map((environment) => textGeneratorConnectionLock(environment));
  const canAdd = locks.includes(null);
  return { canAdd, lock: canAdd ? null : (locks[0] ?? null) };
}

interface SentTextGenerator {
  readonly draft: Pick<TextGeneratorConfig, "kind" | "label" | "baseUrl">;
  /** Where the same one was before, so finding it there later proves nothing. */
  readonly had: ReadonlyArray<EnvironmentId>;
}

export interface TextGeneratorForm {
  /** Null while adding one. */
  readonly editing: TextGeneratorRow | null;
  readonly preset: TextGeneratorPreset["id"];
  readonly baseUrl: string;
  readonly label: string;
  readonly key: SecretSettingDraft;
  readonly attempted: boolean;
  readonly choice: EnvironmentFormChoice<ProvidersEnvironment, SentTextGenerator>;
}

const NO_KEY = secretSettingDraft(undefined);
const presetOf = (id: TextGeneratorPreset["id"]) =>
  TEXT_GENERATOR_PRESETS.find((preset) => preset.id === id)!;

export function textGeneratorForm(
  environments: ReadonlyArray<ProvidersEnvironment>,
  editing: TextGeneratorRow | null,
): TextGeneratorForm {
  const cells = editing?.cells ?? [];
  const [only, ...others] = cells;
  return {
    editing,
    preset: "openai",
    baseUrl: editing?.config.baseUrl ?? "",
    label: editing?.config.label ?? "",
    // A reference names a secret of one environment.
    key: only === undefined || others.length > 0 ? NO_KEY : secretSettingDraft(only.config.apiKey),
    attempted: false,
    choice: environmentFormChoice(
      editing !== null
        ? cells.map(({ environment }) => environment.environmentId)
        : environments.length === 1
          ? [environments[0]!.environmentId]
          : [],
    ),
  };
}

export const toggleTextGeneratorEnvironment = (
  form: TextGeneratorForm,
  environmentId: EnvironmentId,
): TextGeneratorForm => ({
  ...form,
  key: form.key.sourceId === null ? form.key : NO_KEY,
  choice: toggleFormEnvironment(form.choice, environmentId),
});

export function hasTextGeneratorInput(form: TextGeneratorForm): boolean {
  const { editing, baseUrl, label, key } = form;
  const opened = textGeneratorForm([], editing);
  return (
    baseUrl.trim() !== opened.baseUrl ||
    label.trim() !== opened.label ||
    (key.sourceId === null
      ? !isBlankSecretDraft(key)
      : key.sourceId !== opened.key.sourceId || key.text !== opened.key.text)
  );
}

export type TextGeneratorProblem = "baseUrl" | "key";

/** Why a generator can't be saved with this key, or null when it can. */
export function textGeneratorKeyProblem(
  key: Pick<SecretForUrl, "value" | "refused">,
  required: boolean,
  resolve: M = mSource,
): string | null {
  if (key.refused) {
    return resolve(
      msg(
        "This secret was saved for the old URL. Pick another one, or remove this generator and add it again.",
      ),
    );
  }
  return required && key.value === "" ? resolve(msg("Enter the API key.")) : null;
}

/** Said while a new address leaves the saved key behind and none is entered. */
export const textGeneratorKeyNote = (resolve: M = mSource): string =>
  resolve(msg("The saved key isn't sent to a new URL. Enter it again if the new URL needs it."));

/** What the form shows, from the environments as they are now. */
export function textGeneratorView(
  form: TextGeneratorForm,
  environments: ReadonlyArray<ProvidersEnvironment>,
  resolve: M = mSource,
) {
  const { editing } = form;
  const { attempt } = form.choice;
  const edits = new Set(editing?.cells.map(({ environment }) => environment.environmentId));
  const targets = environmentFormTargets({
    environments,
    choice: form.choice,
    // A reply can get lost after the write landed.
    landed: (attempt?.outcome.failed ?? []).flatMap(({ environment: { environmentId } }) => {
      const now = environments.find((entry) => entry.environmentId === environmentId);
      const { draft, had } = attempt!.draft;
      return !had.includes(environmentId) &&
        Object.values(now?.config?.settings.textGenerators ?? {}).some((held) =>
          sameTextGenerator(held, draft),
        )
        ? [environmentId]
        : [];
    }),
    ready: ({ config }) => config !== null,
    lock: (environment) =>
      textGeneratorConnectionLock(
        environment,
        editing?.cells.find((cell) => cell.environment.environmentId === environment.environmentId)
          ?.id,
      ),
    lists: ({ environmentId }) => editing === null || edits.has(environmentId),
  });
  const picked = targets.listed.flatMap((entry) => (entry.picked ? [entry.environment] : []));
  // As they are now, or as they were when the form opened while an environment is offline.
  const saved = picked.flatMap(({ environmentId, config }) => {
    const cell = editing?.cells.find(
      ({ environment }) => environment.environmentId === environmentId,
    );
    return cell === undefined
      ? []
      : [readGenerator(config?.settings.textGenerators ?? {}, cell.id) ?? cell.config];
  });
  const secretSources =
    picked.length === 1 ? settingSecretSources(picked[0]!.config, saved[0]?.apiKey, resolve) : [];
  const preset = presetOf(form.preset);
  const kind = editing?.config.kind ?? preset.kind;
  // Presets know their address; only a server of one's own asks for it.
  const asksBaseUrl =
    editing === null ? form.preset === "custom" : textGeneratorLogo(editing.config) === null;
  const baseUrl =
    editing !== null ? form.baseUrl.trim() : asksBaseUrl ? form.baseUrl.trim() : preset.baseUrl;
  const label = form.label.trim();
  const typed = secretSettingDraftValue(form.key, secretSources);
  const apiKey = typeof typed === "string" ? typed.trim() : typed;
  const needsKey = editing === null && form.preset !== "custom";
  const draft = Option.getOrNull(
    decodeTextGenerator({ kind, ...(label === "" ? {} : { label }), baseUrl, enabled: true }),
  );
  const problems = new Map<TextGeneratorProblem, string>();
  if (draft === null) {
    problems.set("baseUrl", resolve(msg("Enter an http:// or https:// address.")));
  }
  if (apiKey === undefined) {
    problems.set(
      "key",
      secretSources.find(({ id }) => id === form.key.sourceId)?.invalidReferenceMessage ??
        resolve(msg("Enter a valid secret reference.")),
    );
  }
  const keys = (saved.length === 0 ? [null] : saved).map((held) =>
    secretForUrlOrSaved(held && { url: held.baseUrl, secret: held.apiKey }, baseUrl, apiKey ?? ""),
  );
  const keyProblem = keys
    .map((key) => textGeneratorKeyProblem(key, needsKey, resolve))
    .find((problem) => problem !== null);
  if (keyProblem !== undefined && !problems.has("key")) problems.set("key", keyProblem);
  return {
    targets,
    secretSources,
    problems,
    asksBaseUrl,
    needsKey,
    /** Whether a key is saved for this address, which stays unless another is typed. */
    storedKey: keys.some(({ stored }) => stored),
    keyNote:
      apiKey === "" && keys.some(({ leftBehind }) => leftBehind)
        ? textGeneratorKeyNote(resolve)
        : null,
    generator:
      problems.size > 0 || draft === null || apiKey === undefined ? null : { ...draft, apiKey },
  };
}

type TextGeneratorDraft = Pick<TextGeneratorConfig, "kind" | "label" | "baseUrl">;

const sameTextGenerator = (held: TextGeneratorDraft, sent: TextGeneratorDraft) =>
  held.kind === sent.kind &&
  held.baseUrl === sent.baseUrl &&
  (held.label ?? "") === (sent.label ?? "");

export const sameSentTextGenerator = (left: SentTextGenerator, right: SentTextGenerator) =>
  sameTextGenerator(left.draft, right.draft);

interface ListModelsTarget {
  readonly environmentId: EnvironmentId;
  readonly input: ListTextGeneratorModelsInput;
}

export interface TextGeneratorCommands {
  /** The environment's settings now, not when the form last rendered. */
  readonly settings: (
    environmentId: EnvironmentId,
  ) => Pick<ServerSettings, "providerInstances" | "textGenerators"> | null;
  readonly update: (
    environmentId: EnvironmentId,
    patch: {
      readonly textGenerators: Readonly<
        Record<ProviderInstanceId, TextGeneratorConfig | TextGeneratorUpdate | null>
      >;
    },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly listModels: (
    target: ListModelsTarget,
  ) => Promise<AtomCommandResult<ListTextGeneratorModelsResult, unknown>>;
  /** Has open model lists ask again: a saved key changes nothing else that a client can see. */
  readonly rereadModels: (environmentId: EnvironmentId, id: ProviderInstanceId) => void;
}

/** Older servers reject `{ update }`; they keep the plain write they always took. */
const updateEntry = ({ config }: ProvidersEnvironment, next: TextGeneratorConfig) =>
  config?.environment.capabilities.textGeneratorUpdates === true ? { update: next } : next;

const REMOVED: RefusedWrite = { refused: msg("This text generator no longer exists.") };

/** Asks the service for its models with these settings on each environment, then saves them there. */
export async function saveTextGenerator(
  environments: ReadonlyArray<ProvidersEnvironment>,
  { editing, preset, choice }: TextGeneratorForm,
  generator: TextGeneratorConfig,
  { settings, update, listModels, rereadModels }: TextGeneratorCommands,
): Promise<{
  readonly sent: SentTextGenerator;
  readonly outcome: EnvironmentWriteOutcome<ProvidersEnvironment>;
}> {
  const { kind, label, baseUrl } = generator;
  const sent: SentTextGenerator = {
    draft: { kind, baseUrl, ...(label === undefined ? {} : { label }) },
    // The last try can have failed on an environment this one leaves out.
    had: [
      ...new Set([
        ...(choice.attempt && sameTextGenerator(choice.attempt.draft.draft, generator)
          ? choice.attempt.draft.had
          : []),
        ...environments.flatMap(({ environmentId }) =>
          Object.values(settings(environmentId)?.textGenerators ?? {}).some((held) =>
            sameTextGenerator(held, generator),
          )
            ? [environmentId]
            : [],
        ),
      ]),
    ],
  };
  const outcome = await writeToEnvironments(environments, async (environment) => {
    const { environmentId, providers } = environment;
    const current = settings(environmentId) ?? { providerInstances: {}, textGenerators: {} };
    const id =
      editing === null
        ? nextTextGeneratorId(preset, current, providers)
        : editing.cells.find((cell) => cell.environment.environmentId === environmentId)?.id;
    const saved = id === undefined ? undefined : readGenerator(current.textGenerators, id);
    if (id === undefined || (editing !== null && saved === undefined)) return REMOVED;
    const next: TextGeneratorConfig = {
      ...generator,
      apiKey: secretForUrlOrSaved(
        saved === undefined ? null : { url: saved.baseUrl, secret: saved.apiKey },
        baseUrl,
        generator.apiKey,
      ).value,
      enabled: saved?.enabled ?? true,
    };
    const checked = await listModels({ environmentId, input: { id, config: next } });
    if (checked._tag === "Failure") return checked;
    if (editing === null) return update(environmentId, { textGenerators: { [id]: next } });
    // It can be removed during the check, and saving would add it back.
    if (readGenerator(settings(environmentId)?.textGenerators ?? {}, id) === undefined) {
      return REMOVED;
    }
    const result = await update(environmentId, {
      textGenerators: { [id]: updateEntry(environment, next) },
    });
    rereadModels(environmentId, id);
    return result;
  });
  return { sent, outcome };
}

const readGenerator = (generators: TextGenerators, id: ProviderInstanceId) =>
  Object.hasOwn(generators, id) ? generators[id] : undefined;

export const setTextGeneratorEnabled = (
  { environment, id, config }: TextGeneratorCell,
  enabled: boolean,
  update: TextGeneratorCommands["update"],
) =>
  update(environment.environmentId, {
    textGenerators: { [id]: updateEntry(environment, { ...config, enabled }) },
  });

export const removeTextGenerator = (
  cells: ReadonlyArray<TextGeneratorCell>,
  update: TextGeneratorCommands["update"],
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> =>
  writeToEnvironments(
    cells.map(({ environment }) => environment),
    (environment) =>
      update(environment.environmentId, {
        textGenerators: {
          [cells.find((cell) => cell.environment === environment)!.id]: null,
        },
      }),
  );

/** Has a model answer a tiny prompt on each environment, which proves the key and the address. */
export const testTextGenerator = (
  cells: ReadonlyArray<TextGeneratorCell>,
  listModels: TextGeneratorCommands["listModels"],
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> =>
  writeToEnvironments(
    cells.map(({ environment }) => environment),
    (environment) =>
      listModels({
        environmentId: environment.environmentId,
        input: {
          id: cells.find((candidate) => candidate.environment === environment)!.id,
          test: true,
        },
      }),
  );

/** Why something failed, with the environment's name where it could be one of several. */
export const textGeneratorFailure = (
  { failed }: EnvironmentWriteOutcome<ProvidersEnvironment>,
  single: boolean,
  resolve: M = mSource,
): string | null =>
  failed.length === 0
    ? null
    : failed
        .map(({ environment, reason }) =>
          single ? reason(resolve) : `${environment.label}: ${reason(resolve)}`,
        )
        .join("\n");

/** Asks the service for its models again, past the environment's own cache. */
export async function refreshTextGeneratorModels(
  cells: ReadonlyArray<TextGeneratorCell>,
  { listModels, rereadModels }: Pick<TextGeneratorCommands, "listModels" | "rereadModels">,
): Promise<EnvironmentWriteOutcome<ProvidersEnvironment>> {
  const outcome = await writeToEnvironments(
    cells.map(({ environment }) => environment),
    (environment) =>
      listModels({
        environmentId: environment.environmentId,
        input: {
          id: cells.find((candidate) => candidate.environment === environment)!.id,
          refresh: true,
        },
      }),
  );
  for (const { environment, id } of cells) rereadModels(environment.environmentId, id);
  return outcome;
}

type ModelsKey = readonly [
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  // The connection settings, so editing them asks again instead of reusing a stale list.
  kind: TextGeneratorKind,
  baseUrl: string,
  apiKey: TextGeneratorConfig["apiKey"],
];

export const textGeneratorModelsKey = (
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  { kind, baseUrl, apiKey }: TextGeneratorConfig,
): string => JSON.stringify([environmentId, id, kind, baseUrl, apiKey] satisfies ModelsKey);

/** Each saved generator's model list, by `textGeneratorModelsKey`. */
export function createTextGeneratorModelAtoms<E>(
  command: AtomCommand<ListModelsTarget, ListTextGeneratorModelsResult, E>,
) {
  const refreshCountAtom = Atom.family((key: string) =>
    Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`text-generator-refresh:${key}`)),
  );
  const modelsAtom = Atom.family((key: string) => {
    const [environmentId, id] = JSON.parse(key) as ModelsKey;
    return Atom.make((get) => {
      // Read again after a refresh; the server's cache already holds the new list by then.
      get(refreshCountAtom(`${environmentId}:${id}`));
      return command
        .run(get.registry, { environmentId, input: { id } })
        .pipe(Effect.map(({ models }) => models));
    }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`text-generator-models:${key}`));
  });
  return {
    modelsAtom,
    /** The lists for a JSON array of keys, in its order. */
    catalogAtom: Atom.family((keys: string) =>
      Atom.make((get) =>
        (JSON.parse(keys) as ReadonlyArray<string>).map((key) => get(modelsAtom(key))),
      ).pipe(Atom.withLabel(`text-generator-catalog:${keys}`)),
    ),
    /**
     * Has open lists ask the server again. Needed after a saved key changes: clients only see the
     * redaction marker, so the key does not change with it.
     */
    reread: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      id: ProviderInstanceId,
    ) => {
      const atom = refreshCountAtom(`${environmentId}:${id}`);
      registry.set(atom, registry.get(atom) + 1);
    },
  };
}

export interface TextGeneratorModelRow {
  readonly id: string;
  readonly name: string;
  /** The environments that list it, when not all of them do. */
  readonly where: string | Msg | null;
}

/** The cells whose models can be listed, and what to say when only settings access is missing. */
export function textGeneratorModelCells(cells: ReadonlyArray<TextGeneratorCell>) {
  const running = cells.filter(({ environment, config }) => environment.online && config.enabled);
  const lockOf = ({ environment, id }: TextGeneratorCell) =>
    textGeneratorConnectionLock(environment, id);
  const listable = running.filter((cell) => lockOf(cell) === null);
  return {
    cells: listable,
    lock: listable.length === 0 && running[0] !== undefined ? lockOf(running[0]) : null,
  };
}

/** The models of a generator, each once, and what kept a list from loading. */
export function textGeneratorModelRows(
  cells: ReadonlyArray<TextGeneratorCell>,
  results: ReadonlyArray<AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, unknown>>,
  query: string,
  resolve: M = mSource,
) {
  const found = new Map<string, { readonly name: string; readonly labels: string[] }>();
  const problems: string[] = [];
  let loaded = 0;
  let loading = false;
  for (const [index, { environment }] of cells.entries()) {
    const result = results[index];
    // A list that loaded before stays while a newer request runs or after it failed.
    const models = result && AsyncResult.getOrElse(result, () => null);
    if (models) {
      loaded += 1;
      for (const { id, name } of models) {
        const model = found.get(id) ?? { name, labels: [] };
        model.labels.push(environment.label);
        found.set(id, model);
      }
    }
    if (result?._tag === "Failure") {
      const reason = Cause.hasInterruptsOnly(result.cause)
        ? resolve(msg("The connection dropped before this finished."))
        : (errorDisplayMessage(Cause.squash(result.cause), resolve) ??
          resolve(msg("The environment request failed.")));
      problems.push(cells.length === 1 ? reason : `${environment.label}: ${reason}`);
    } else if (!models) loading = true;
  }
  const needle = foldSearchText(query.trim());
  return {
    rows: [...found].flatMap(([id, { name, labels }]): TextGeneratorModelRow[] =>
      foldSearchText(id).includes(needle) || foldSearchText(name).includes(needle)
        ? [
            {
              id,
              name,
              where:
                labels.length === loaded
                  ? null
                  : labels.length === 1
                    ? labels[0]!
                    : msg`${{ count: labels.length }} of ${{ total: loaded }}`,
            },
          ]
        : [],
    ),
    loading,
    problem: problems.length === 0 ? null : problems.join("\n"),
  };
}
