import {
  type TranslateChatTextInput,
  MAX_TRANSLATION_LENGTH,
  chatTranslationDestination,
  type ManagedPolicySummary,
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ProviderInstanceId,
  TextGenerationError,
  type TextGeneratorConfig,
  TextGeneratorError,
  type TextGeneratorModel,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient } from "effect/http";

import { translateGoogleCloud } from "./GoogleCloudTranslation.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly translate: (
      input: TranslateChatTextInput,
    ) => Effect.Effect<string, TextGeneratorError>;
    readonly translateStream: (
      input: TranslateChatTextInput,
    ) => Stream.Stream<string, TextGeneratorError>;
    readonly listModels: (
      input: ListTextGeneratorModelsInput,
    ) => Effect.Effect<ListTextGeneratorModelsResult, TextGeneratorError>;
  }
>()("t3/textGeneration/TextGenerators") {}

interface CachedModels {
  readonly config: TextGeneratorConfig;
  readonly models: ReadonlyArray<TextGeneratorModel>;
}

/** The generator's name for messages: its label, else the host it reaches. */
const generatorLabel = (config: TextGeneratorConfig) => {
  if (config.label) return config.label;
  try {
    return new URL(config.baseUrl).host;
  } catch {
    return "The model API";
  }
};

export function translationCapabilities(policy: ManagedPolicySummary | undefined) {
  const available = policy?.limits?.providers?.allowedDrivers === undefined;
  return { chatTranslationAvailable: available, googleCloudTranslationAvailable: available };
}

const translationInstructions = (prompt: string, targetLanguage: string) =>
  prompt.includes("{targetLanguage}")
    ? prompt.replaceAll("{targetLanguage}", () => targetLanguage)
    : prompt + "\nTarget language: " + targetLanguage;

const translationFailedError = () =>
  new TextGeneratorError({
    detail: "Translation failed. Check the model settings or try again.",
  });

const boundStreamLength = (stream: Stream.Stream<string, TextGeneratorError>) =>
  Stream.suspend(() => {
    let total = 0;
    return stream.pipe(
      Stream.mapEffect((chunk) => {
        total += chunk.length;
        return total > MAX_TRANSLATION_LENGTH
          ? Effect.fail(
              new TextGeneratorError({
                detail: "Translation is too long. Select a shorter passage.",
              }),
            )
          : Effect.succeed(chunk);
      }),
    );
  });

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed = !translationCapabilities(settingsService.managedPolicy)
    .chatTranslationAvailable;

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () =>
          new TextGeneratorRequestError({ detail: "Couldn't read this environment's settings." }),
      ),
    );
    return textGeneratorForSelection(settings, id);
  });

  const connect = Effect.fn("TextGenerators.connect")(function* (config: TextGeneratorConfig) {
    const label = generatorLabel(config);
    const apiKey = yield* requireSettingsSecret(secrets, config.apiKey).pipe(
      Effect.mapError((cause) => new TextGeneratorRequestError({ detail: cause.message, cause })),
    );
    return { baseUrl: config.baseUrl, apiKey, label } satisfies TextGeneratorConnection;
  });

  const runnerFor =
    (config: TextGeneratorConfig): TextGenerationOperations.Runner =>
    (request) => {
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const label = generatorLabel(config);
      return connect(config).pipe(
        Effect.flatMap((connection) =>
          driver.generate(connection, request.modelSelection.model, request.prompt),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(
          (error) =>
            new TextGenerationError({
              operation: request.operation,
              detail: error.detail,
              cause: error,
            }),
        ),
        Effect.flatMap((text) => TextGenerationOperations.decodeJsonReply(request, label, text)),
      );
    };

  const runner = Effect.fn("TextGenerators.runner")(function* (id: ProviderInstanceId) {
    const config = yield* readConfig(id).pipe(Effect.orElseSucceed(() => undefined));
    if (config === undefined) return undefined;
    const label = generatorLabel(config);
    if (!config.enabled) {
      return ((request) =>
        Effect.fail(
          new TextGenerationError({
            operation: request.operation,
            detail: `${label} is off. Turn it on in Settings → Providers.`,
          }),
        )) satisfies TextGenerationOperations.Runner;
    }
    return TextGenerationOperations.withoutInvestigation(label, runnerFor(config));
  });

  const listModels = Effect.fn("TextGenerators.listModels")(
    function* (input: ListTextGeneratorModelsInput) {
      if (allowListed) {
        return yield* new TextGeneratorRequestError({
          detail: "Your organization's provider policy turns off text generators.",
        });
      }
      const saved = yield* readConfig(input.id);
      const config =
        input.config === undefined
          ? saved
          : input.config.apiKey === SECRET_REDACTED
            ? // The saved key goes only to the endpoint it was saved for.
              {
                ...input.config,
                apiKey: saved?.baseUrl === input.config.baseUrl ? saved.apiKey : "",
              }
            : input.config;
      if (config === undefined) {
        return yield* new TextGeneratorRequestError({
          detail: "That text generator no longer exists.",
        });
      }
      // Checking unsaved settings, or testing, must reach the API rather than trust the cache.
      const fresh = input.config !== undefined || input.test === true;
      const cached = (yield* Ref.get(modelCache)).get(input.id);
      // Keyed on the whole config so a changed URL or key never serves another API's list.
      if (
        !fresh &&
        input.refresh !== true &&
        cached !== undefined &&
        Equal.equals(cached.config, config)
      ) {
        return { models: cached.models };
      }
      const connection = yield* connect(config);
      const driver = TEXT_GENERATOR_DRIVERS[config.kind];
      const models = yield* driver
        .listModels(connection)
        .pipe(Effect.provideService(HttpClient.HttpClient, http));
      if (input.test === true) {
        // An explicit test sends one tiny request: some APIs list models without checking the key.
        const model =
          input.model ??
          (
            models.find((candidate) =>
              /(?:^|[^a-z])(?:haiku|mini|flash|nano)(?:$|[^a-z])/i.test(candidate.id),
            ) ?? models[0]
          )?.id;
        if (model === undefined) {
          return yield* new TextGeneratorRequestError({
            detail: `${connection.label} lists no models to test with.`,
          });
        }
        yield* driver
          .generate(connection, model, "Reply with OK.")
          .pipe(Effect.provideService(HttpClient.HttpClient, http));
        return { models, testedModel: model };
      }
      yield* Ref.update(modelCache, (current) =>
        new Map(current).set(input.id, { config, models }),
      );
      return { models };
    },
    Effect.mapError((error) => new TextGeneratorError({ detail: error.detail })),
  );

  const resolveTranslationTarget = Effect.fn("TextGenerators.resolveTranslationTarget")(function* (
    input: TranslateChatTextInput,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        () => new TextGeneratorError({ detail: "Could not load translation settings." }),
      ),
    );
    const { selection, prompt } = settings.chatTranslation;
    const config = selection && textGeneratorForSelection(settings, selection.instanceId);
    const destination = chatTranslationDestination(settings.chatTranslation, config);
    if (allowListed || !destination) {
      return yield* new TextGeneratorError({
        detail: settings.chatTranslation.useGoogleCloud
          ? "Google Cloud Translation is unavailable. Check the environment policy and API key."
          : "Choose an enabled model in Settings → Translation.",
      });
    }
    if (destination !== input.destination) {
      return yield* new TextGeneratorError({
        detail: "The translation model changed. Reopen the translation to use it.",
      });
    }
    if (settings.chatTranslation.useGoogleCloud) {
      const key = yield* requireSettingsSecret(secrets, settings.chatTranslation.googleApiKey).pipe(
        Effect.mapError(
          () => new TextGeneratorError({ detail: "Could not read the Google Cloud API key." }),
        ),
      );
      if (!key)
        return yield* new TextGeneratorError({
          detail: "Set the Google Cloud Translation API key.",
        });
      return { _tag: "google" as const, key };
    }
    if (!config || !selection)
      return yield* new TextGeneratorError({ detail: "Select a translation model." });
    const connection = yield* connect(config).pipe(Effect.mapError(translationFailedError));
    return {
      _tag: "model" as const,
      kind: config.kind,
      connection,
      model: selection.model,
      instructions: translationInstructions(prompt, input.targetLanguage),
    };
  });

  const translate = Effect.fn("TextGenerators.translate")(function* (
    input: TranslateChatTextInput,
  ) {
    const target = yield* resolveTranslationTarget(input);
    if (target._tag === "google") {
      return yield* translateGoogleCloud(input, target.key).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
    }
    const text = yield* TEXT_GENERATOR_DRIVERS[target.kind]
      .generate(target.connection, target.model, input.text, target.instructions)
      .pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError(translationFailedError),
      );
    if (text.length > MAX_TRANSLATION_LENGTH) {
      return yield* new TextGeneratorError({
        detail: "Translation is too long. Select a shorter passage.",
      });
    }
    return text;
  });

  const translateStream = (
    input: TranslateChatTextInput,
  ): Stream.Stream<string, TextGeneratorError> =>
    Stream.unwrap(
      resolveTranslationTarget(input).pipe(
        Effect.map((target) => {
          if (target._tag === "google") {
            return Stream.fromEffect(
              translateGoogleCloud(input, target.key).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            );
          }
          return TEXT_GENERATOR_DRIVERS[target.kind]
            .generateStream(target.connection, target.model, input.text, target.instructions)
            .pipe(
              Stream.provideService(HttpClient.HttpClient, http),
              Stream.mapError(translationFailedError),
              boundStreamLength,
            );
        }),
      ),
    ).pipe(Stream.withSpan("TextGenerators.translateStream"));

  return TextGenerators.of({ runner, listModels, translate, translateStream });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide([SecretResolverLayer.layer, FetchHttpClient.layer]),
);
