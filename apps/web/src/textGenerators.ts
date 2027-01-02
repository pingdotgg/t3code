import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  addTextGenerator as addTextGeneratorTo,
  createTextGeneratorModelAtoms,
  textGeneratorBrand,
  textGeneratorDisplayName,
  textGeneratorModelsKey,
  type TextGeneratorPreset,
} from "@t3tools/client-runtime/text-generators";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type {
  ServerSettings,
  TextGeneratorConfig,
  TextGeneratorModel,
} from "@t3tools/contracts/settings";
import { getMessages, useMessages } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
  providerInstanceEntriesFor,
} from "./providerInstances";
import type { MessageResolver } from "./i18n/messages";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { formatEnvironmentQueryError } from "./state/query";
import { serverEnvironment } from "./state/server";

const textGeneratorModels = createTextGeneratorModelAtoms(
  serverEnvironment.listTextGeneratorModels,
);

/** Has open pickers ask the server again, as after a saved key changed. */
export const rereadTextGeneratorModels = (environmentId: EnvironmentId, id: ProviderInstanceId) =>
  textGeneratorModels.reread(appAtomRegistry, environmentId, id);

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

/** Saves a new generator. Resolves to the id it got, or the error to show. */
export async function addTextGenerator(
  environmentId: EnvironmentId,
  preset: TextGeneratorPreset["id"],
  config: TextGeneratorConfig,
  providers: ReadonlyArray<ServerProvider>,
): Promise<{ readonly id: ProviderInstanceId } | { readonly error: string }> {
  const { id, result } = await addTextGeneratorTo(
    {
      environmentId,
      config: appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      providers,
    },
    preset,
    config,
    {
      settings: (target) => appAtomRegistry.get(serverEnvironment.settingsValueAtom(target)),
      update: (target, patch) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId: target, input: { patch } },
          // A failure's cause can hold the key, so it's shown and not logged.
          { reportFailure: false, reportDefect: false },
        ),
    },
  );
  if (result._tag === "Failure") {
    return { error: formatEnvironmentQueryError(result.cause, await getMessages()) };
  }
  rereadTextGeneratorModels(environmentId, id);
  return { id };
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
    textGeneratorModels.modelsAtom(textGeneratorModelsKey(environmentId, id, config)),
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
            key: textGeneratorModelsKey(environmentId, id, config),
          }));
  const results = useAtomValue(
    textGeneratorModels.catalogAtom(JSON.stringify(generators.map((generator) => generator.key))),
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
