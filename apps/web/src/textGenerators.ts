import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
  type TextGeneratorConfig,
  type TextGeneratorKind,
  type TextGeneratorModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { getMessages, mSource, msg, useMessages } from "gt-react";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
} from "./providerInstances";
import type { MessageResolver } from "./i18n/messages";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { formatEnvironmentQueryError } from "./state/query";
import { serverEnvironment } from "./state/server";

export interface TextGeneratorPreset {
  readonly id: "openai" | "openrouter" | "anthropic" | "custom";
  readonly label: string;
  readonly kind: TextGeneratorKind;
  /** Empty for a custom server, whose URL the user enters. */
  readonly baseUrl: string;
}

export interface DiscoveredTextGeneratorModels {
  readonly key: string;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** Keeps a fetched catalog tied to the exact endpoint and credentials that produced it. */
export function textGeneratorConfigKey(config: TextGeneratorConfig): string {
  return JSON.stringify(config);
}

export function discoveredModelsForConfig(
  discovered: DiscoveredTextGeneratorModels | null,
  config: TextGeneratorConfig | null,
): ReadonlyArray<TextGeneratorModel> | null {
  if (config === null || discovered?.key !== textGeneratorConfigKey(config)) return null;
  return discovered.models;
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
  resolve: MessageResolver = mSource,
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

type ModelsKey = readonly [
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  // The connection settings, so editing them asks again instead of reusing a stale list.
  kind: TextGeneratorKind,
  baseUrl: string,
  apiKey: TextGeneratorConfig["apiKey"],
];

const refreshCountAtom = Atom.family((key: string) =>
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel(`text-generator-refresh:${key}`)),
);

const textGeneratorModelsAtom = Atom.family((key: string) => {
  const [environmentId, id] = JSON.parse(key) as ModelsKey;
  return Atom.make((get) => {
    // Read again after a refresh; the server's cache already holds the new list by then.
    get(refreshCountAtom(`${environmentId}:${id}`));
    return serverEnvironment.listTextGeneratorModels
      .run(get.registry, { environmentId, input: { id } })
      .pipe(Effect.map((result) => result.models));
  }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`text-generator-models:${key}`));
});

const textGeneratorCatalogAtom = Atom.family((keys: string) =>
  Atom.make((get) =>
    (JSON.parse(keys) as ReadonlyArray<string>).map((key) => get(textGeneratorModelsAtom(key))),
  ).pipe(Atom.withLabel(`text-generator-catalog:${keys}`)),
);

/**
 * Has open pickers ask the server again. Needed after a saved key changes: clients only see the
 * redaction marker, so the cache key does not change with it.
 */
export function rereadTextGeneratorModels(environmentId: EnvironmentId, id: ProviderInstanceId) {
  const atom = refreshCountAtom(`${environmentId}:${id}`);
  appAtomRegistry.set(atom, appAtomRegistry.get(atom) + 1);
}

/**
 * Asks the API for its model list again, skipping the server's cache, then has open pickers
 * read it. Resolves to the model count, or the error to show.
 */
export async function refreshTextGeneratorModels(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
): Promise<{ readonly count: number } | { readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, refresh: true } },
    { reportFailure: false },
  );
  rereadTextGeneratorModels(environmentId, id);
  return result._tag === "Success"
    ? { count: result.value.models.length }
    : { error: formatEnvironmentQueryError(result.cause, await getMessages()) };
}

/** Lists the models unsaved settings reach, to check them before saving. */
export async function checkTextGeneratorConfig(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
): Promise<{ readonly models: ReadonlyArray<TextGeneratorModel> } | { readonly error: string }> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, config } },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? { models: result.value.models }
    : { error: formatEnvironmentQueryError(result.cause, await getMessages()) };
}

/**
 * Has a saved generator's model answer a tiny prompt. Some APIs list models without checking the
 * key, so only this proves the key, endpoint, and model together. Resolves to the error, if any.
 */
export async function testTextGeneratorModel(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  model: string,
): Promise<string | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.listTextGeneratorModels,
    { environmentId, input: { id, test: true, model } },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? null
    : formatEnvironmentQueryError(result.cause, await getMessages());
}

/** A saved text generator's model list, shared with the pickers. */
export function useTextGeneratorModels(
  environmentId: EnvironmentId,
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
): AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, unknown> {
  return useAtomValue(
    textGeneratorModelsAtom(
      JSON.stringify([
        environmentId,
        id,
        config.kind,
        config.baseUrl,
        config.apiKey,
      ] satisfies ModelsKey),
    ),
  );
}

function toProviderModel(model: TextGeneratorModel): ServerProviderModel {
  return { slug: model.id, name: model.name, isCustom: false, capabilities: null };
}

/** Picker stand-in for a text generator. It never leaves the settings pickers. */
function textGeneratorSnapshot(
  id: ProviderInstanceId,
  config: TextGeneratorConfig,
  result: AsyncResult.AsyncResult<ReadonlyArray<TextGeneratorModel>, unknown>,
  selectedModels: ReadonlyArray<string>,
  resolve: MessageResolver,
): ServerProvider {
  const discovered = AsyncResult.isSuccess(result) ? result.value.map(toProviderModel) : [];
  const missing = [...new Set(selectedModels)]
    .filter((slug) => !discovered.some((model) => model.slug === slug))
    .map((slug): ServerProviderModel => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    }));
  const failure =
    result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, resolve) : undefined;
  return {
    instanceId: id,
    driver: textGeneratorBrand(config),
    displayName: textGeneratorDisplayName(config, resolve),
    supportsTextGeneration: true,
    enabled: config.enabled,
    installed: true,
    version: null,
    status: failure === undefined ? "ready" : "error",
    ...(failure === undefined ? {} : { message: failure }),
    auth: { status: "unknown" },
    checkedAt: new Date(0).toISOString(),
    models: [...discovered, ...missing],
    slashCommands: [],
    skills: [],
  };
}

/**
 * The environment's text generation providers plus its enabled text generators, for the pickers
 * that may write text. Text generators replace a provider instance with the same id, as the
 * server does. Selections listed in `selections` keep their model while the list loads.
 */
export function useTextGenerationTargets(input: {
  readonly environmentId: EnvironmentId | null;
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators"
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  readonly selections: ReadonlyArray<ModelSelection | null | undefined>;
}): {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
} {
  const { environmentId, settings } = input;
  const resolve = useMessages();
  const generators =
    environmentId === null
      ? []
      : (
          Object.entries(settings.textGenerators) as Array<
            [ProviderInstanceId, TextGeneratorConfig]
          >
        )
          .filter(([, config]) => config.enabled)
          .map(([id, config]) => ({
            id,
            config,
            key: JSON.stringify([
              environmentId,
              id,
              config.kind,
              config.baseUrl,
              config.apiKey,
            ] satisfies ModelsKey),
          }));
  const results = useAtomValue(
    textGeneratorCatalogAtom(JSON.stringify(generators.map((generator) => generator.key))),
  );
  const generatorProviders = generators.map(({ id, config }, index) =>
    textGeneratorSnapshot(
      id,
      config,
      results[index] ?? AsyncResult.initial(),
      input.selections.flatMap((selection) =>
        selection?.instanceId === id && selection.model ? [selection.model] : [],
      ),
      resolve,
    ),
  );
  const providers = input.providers.filter(
    (provider) => !Object.hasOwn(settings.textGenerators, provider.instanceId),
  );
  return {
    providers: [...providers, ...generatorProviders],
    // Project provider overrides do not apply to text generators, so their entries skip them.
    entries: [
      ...providerInstanceEntriesFor(providers, settings, input.projectId),
      ...deriveProviderInstanceEntries(generatorProviders),
    ],
  };
}
