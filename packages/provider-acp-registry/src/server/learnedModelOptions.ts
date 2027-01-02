import { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import type { AcpRegistrySettings } from "../settings.ts";
import type { AcpRegistryLiveConfiguration } from "./probe.ts";

/** The options an ACP agent reports for one model only (thought_level, model_config), by model. */
export type AcpRegistryLearnedModelOptions = ReadonlyMap<
  string,
  ReadonlyArray<ProviderOptionDescriptor>
>;

const decodeStored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: Schema.String,
      version: Schema.NullOr(Schema.String),
      models: Schema.Record(Schema.String, Schema.Array(ProviderOptionDescriptor)),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hash = Effect.fn("AcpRegistryLearnedModelOptions.hash")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  const json = yield* encodeJson(value).pipe(Effect.orDie);
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.orDie);
  return Hex.encode(digest);
});

interface LearnedState {
  readonly version: string | null;
  readonly models: AcpRegistryLearnedModelOptions;
  readonly saved:
    | { readonly version: string | null; readonly models: AcpRegistryLearnedModelOptions }
    | undefined;
}

/** The value `known` has for `option`, when `option` still offers it. */
function offeredValue(
  option: ProviderOptionDescriptor,
  known: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): string | boolean | undefined {
  const value = known?.find(({ id }) => id === option.id)?.currentValue;
  return option.type === "boolean"
    ? typeof value === "boolean"
      ? value
      : undefined
    : option.options.some((choice) => choice.id === value)
      ? value
      : undefined;
}

function withOptionValue(
  option: ProviderOptionDescriptor,
  value: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (option.type === "boolean") {
    const { currentValue: _previous, ...rest } = option;
    return typeof value === "boolean" ? { ...rest, currentValue: value } : rest;
  }
  const { currentValue: _previous, ...rest } = option;
  return typeof value === "string" ? { ...rest, currentValue: value } : rest;
}

/**
 * Per-model options kept on disk, trusted only for the agent version they were read from.
 * Live sessions replace an entry; discovery only fills models nothing has reported yet, and
 * the defaults a live session could not name.
 */
export const makeAcpRegistryLearnedModelOptionsStore = Effect.fn(
  "makeAcpRegistryLearnedModelOptionsStore",
)(function* (input: {
  readonly cacheDir: string;
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(
    input.cacheDir,
    `acp-model-options-${yield* hash(input.instanceId)}.json`,
  );
  const binding = yield* hash({
    // Files without this hold the values of whichever session reported last.
    values: "agent-defaults",
    source: input.settings.source,
    agentId: input.settings.agentId,
    commandPath: input.settings.commandPath,
    commandArgs: input.settings.commandArgs,
    distribution: input.settings.distribution,
  });
  const saved = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeStored),
    Effect.orElseSucceed(() => undefined),
  );
  const state = yield* Ref.make<LearnedState>({
    version: null,
    models: new Map(),
    saved:
      saved?.binding === binding
        ? { version: saved.version, models: new Map(Object.entries(saved.models)) }
        : undefined,
  });
  const lock = yield* Semaphore.make(1);
  const persist = (current: LearnedState) =>
    writeFileStringAtomically({
      filePath,
      contents: JSON.stringify({
        binding,
        version: current.version,
        models: Object.fromEntries(current.models),
      }),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError(() => Effect.logWarning("Could not save ACP model options.")),
      Effect.ignore,
    );
  const update = (next: (current: LearnedState) => LearnedState) =>
    lock.withPermit(
      Ref.modify(state, (current) => {
        const updated = next(current);
        return [updated === current ? undefined : updated, updated] as const;
      }).pipe(
        Effect.flatMap((updated) => (updated === undefined ? Effect.void : persist(updated))),
      ),
    );

  return {
    get: Ref.get(state).pipe(Effect.map((current) => current.models)),
    setVersion: (version: string | null) =>
      update((current) => {
        if (version === null || version === current.version) return current;
        // Options learned before the version was known came from this same binary.
        const learnedThisRun = current.version === null ? current.models : new Map();
        const stored =
          current.saved?.version === version ? current.saved.models : new Map<string, never>();
        return { version, models: new Map([...stored, ...learnedThisRun]), saved: undefined };
      }),
    learn: (
      modelId: string,
      options: ReadonlyArray<ProviderOptionDescriptor>,
      source: "live" | "discovered",
    ) =>
      update((current) => {
        const existing = current.models.get(modelId);
        const next =
          source === "discovered" && existing !== undefined
            ? existing.map((option) =>
                option.currentValue === undefined
                  ? withOptionValue(option, offeredValue(option, options))
                  : option,
              )
            : options;
        if (existing !== undefined && Equal.equals(existing, next)) return current;
        return { ...current, models: new Map(current.models).set(modelId, next) };
      }),
    clear: update((current) => ({ ...current, models: new Map(), saved: undefined })),
  };
});

/** The model-specific options a session reported for its current model. */
export function acpRegistryCurrentModelOptions(
  configuration: AcpRegistryLiveConfiguration,
):
  | { readonly modelId: string; readonly options: ReadonlyArray<ProviderOptionDescriptor> }
  | undefined {
  // An empty report without a model select is a placeholder, not a statement about the model.
  if (
    configuration.currentModelId === null ||
    (configuration.configOptions.length === 0 && configuration.modelsFromModelSelect !== true)
  ) {
    return undefined;
  }
  const modelOptionIds = new Set(configuration.modelOptionIds ?? []);
  return {
    modelId: configuration.currentModelId,
    options: configuration.configOptions.filter((option) => modelOptionIds.has(option.id)),
  };
}

/**
 * A live session's options with the agent's default values, as a probe or discovery read them.
 * The session's own values belong to its thread; an option with no known default names none.
 */
export function withAcpRegistryDefaultOptionValues(
  configuration: AcpRegistryLiveConfiguration,
  models: ReadonlyArray<ServerProviderModel>,
  learned: AcpRegistryLearnedModelOptions,
): AcpRegistryLiveConfiguration {
  const { currentModelId } = configuration;
  const modelOptionIds = new Set(configuration.modelOptionIds ?? []);
  const learnedOptions = currentModelId === null ? undefined : learned.get(currentModelId);
  const isCurrent = (model: ServerProviderModel) =>
    currentModelId === null ? model.isDefault === true : model.slug === currentModelId;
  const defaultValue = (option: ProviderOptionDescriptor) => {
    const learnedValue = offeredValue(option, learnedOptions);
    if (learnedValue !== undefined) return learnedValue;
    const valueFrom = (matches: (model: ServerProviderModel) => boolean) => {
      for (const model of models) {
        if (!matches(model)) continue;
        const value = offeredValue(option, model.capabilities?.optionDescriptors);
        if (value !== undefined) return value;
      }
      return undefined;
    };
    return (
      valueFrom(isCurrent) ?? (modelOptionIds.has(option.id) ? undefined : valueFrom(() => true))
    );
  };
  return {
    ...configuration,
    configOptions: configuration.configOptions.map((option) =>
      withOptionValue(option, defaultValue(option)),
    ),
  };
}

/** Adds learned options to models that are not the session's own and lack them. */
export function withAcpRegistryLearnedModelOptions(
  provider: ServerProvider,
  learned: AcpRegistryLearnedModelOptions,
): ServerProvider {
  if (learned.size === 0) return provider;
  let changed = false;
  const models = provider.models.map((model): ServerProviderModel => {
    const options = learned.get(model.slug);
    if (model.isCustom || model.isDefault === true || options === undefined) return model;
    const current = model.capabilities?.optionDescriptors ?? [];
    // Levels the model advertises itself (`_meta`) keep their place.
    const missing = options.filter((option) => !current.some(({ id }) => id === option.id));
    if (missing.length === 0) return model;
    changed = true;
    return {
      ...model,
      capabilities: createModelCapabilities({ optionDescriptors: [...current, ...missing] }),
    };
  });
  return changed ? { ...provider, models } : provider;
}

/**
 * Visible models whose options or their defaults are not known yet: favorites first, then the
 * user's model order, then the agent's. Models that advertise their levels are skipped.
 */
export function acpRegistryModelsToDiscover(input: {
  readonly provider: Pick<ServerProvider, "instanceId" | "models">;
  readonly settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">;
  readonly learned: AcpRegistryLearnedModelOptions;
  /** Models already read this run. One whose agent names no default is not read again. */
  readonly discovered: ReadonlySet<string>;
}): ReadonlyArray<string> {
  const { provider, settings, learned, discovered } = input;
  const preferences = settings.providerModelPreferences?.[provider.instanceId];
  const hidden = new Set(preferences?.hiddenModels ?? []);
  const rank = (slugs: ReadonlyArray<string>) =>
    new Map(slugs.map((slug, index) => [slug, index] as const));
  const favoriteRank = rank(
    (settings.favorites ?? [])
      .filter((favorite) => favorite.provider === provider.instanceId)
      .map((favorite) => favorite.model),
  );
  const orderRank = rank(preferences?.modelOrder ?? []);
  const catalogRank = rank(provider.models.map((model) => model.slug));
  const ranked = (ranks: ReadonlyMap<string, number>, slug: string) =>
    ranks.get(slug) ?? Number.POSITIVE_INFINITY;
  return provider.models
    .filter(
      (model) =>
        !model.isCustom &&
        model.isDefault !== true &&
        !hidden.has(model.slug) &&
        (learned.has(model.slug)
          ? !discovered.has(model.slug) &&
            learned.get(model.slug)!.some((option) => option.currentValue === undefined)
          : !(model.capabilities?.optionDescriptors ?? []).some(
              (option) => option.type === "select" && option.role === "reasoning",
            )),
    )
    .map((model) => model.slug)
    .toSorted(
      (a, b) =>
        ranked(favoriteRank, a) - ranked(favoriteRank, b) ||
        ranked(orderRank, a) - ranked(orderRank, b) ||
        ranked(catalogRank, a) - ranked(catalogRank, b),
    );
}
