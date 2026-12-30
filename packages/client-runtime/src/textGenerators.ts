import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ServerSettings,
  TextGeneratorConfig,
  type TextGeneratorKind,
  type TextGeneratorUpdate,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type M, mSource, msg, type Msg } from "gt-i18n";

import { type EnvironmentFormChoice } from "./environmentForm.ts";
import { type MatrixRow } from "./environmentMatrix.ts";
import { providerClients } from "./providerClients.ts";
import { type ProvidersEnvironment } from "./providersMatrix.ts";
import { type SecretForUrl, type SecretSettingDraft } from "./secretRequest.ts";
import type { AtomCommand, AtomCommandResult } from "./state/runtime.ts";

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
