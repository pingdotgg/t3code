import {
  type ListTextGeneratorModelsInput,
  type ListTextGeneratorModelsResult,
  type ProviderInstanceId,
  TextGenerationError,
  type TextGeneratorConfig,
  TextGeneratorError,
  type TextGeneratorModel,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  generateChatCompletion,
  sendJson,
  TEXT_GENERATOR_DRIVERS,
  type TextGeneratorConnection,
  TextGeneratorRequestError,
} from "./textGeneratorDrivers.ts";

import { PurposeChoice, type PurposeEvidence, transitionQuestion } from "./threadPurposeChoice.ts";

export type PurposeClassifier = ProviderInstanceId | { readonly socketPath: string };

/** Text generators configured in settings: model APIs that generate text but cannot run agents. */
export class TextGenerators extends Context.Service<
  TextGenerators,
  {
    /** The runner for a text generator id, or undefined when the id names no text generator. */
    readonly runner: (
      id: ProviderInstanceId,
    ) => Effect.Effect<TextGenerationOperations.Runner | undefined>;
    readonly classifyPurpose: (
      id: PurposeClassifier,
      state: PurposeEvidence,
    ) => Effect.Effect<typeof PurposeChoice.Type, TextGeneratorRequestError>;
    readonly localQwen: (
      id: ProviderInstanceId | { port: number },
      model: string,
      system: string,
      input: string,
    ) => Effect.Effect<string, TextGeneratorRequestError>;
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

/** @public */
export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const modelCache = yield* Ref.make(new Map<ProviderInstanceId, CachedModels>());
  // Settings already drop saved generators under an allow-list; this stops unsaved ones too.
  const allowListed =
    settingsService.managedPolicy?.limits?.providers?.allowedDrivers !== undefined;

  const readConfig = Effect.fn("TextGenerators.readConfig")(function* (id: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TextGeneratorRequestError({
            detail: "Couldn't read this environment's settings.",
            cause,
          }),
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
          (models.find((candidate) => /haiku|mini|flash|nano/i.test(candidate.id)) ?? models[0])
            ?.id;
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

  const localQwen = Effect.fn("TextGenerators.localQwen")(function* (
    id: ProviderInstanceId | { port: number },
    model: string,
    system: string,
    input: string,
  ) {
    if (typeof id !== "string") {
      if (allowListed)
        return yield* new TextGeneratorRequestError({ detail: "Text generators disabled." });
      const connection = {
        baseUrl: `http://127.0.0.1:${id.port}/v1`,
        label: "Local Qwen",
        apiKey: "",
      };
      return yield* generateChatCompletion(connection, model, input, system).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      );
    }
    const config = yield* readConfig(id);
    if (
      allowListed ||
      !config?.enabled ||
      config.kind !== "openaiCompatible" ||
      !["127.0.0.1", "[::1]"].includes(new URL(config.baseUrl).hostname)
    ) {
      return yield* new TextGeneratorRequestError({
        detail: "Thread purpose requires an enabled loopback text generator.",
      });
    }
    const connection = yield* connect(config);
    return yield* generateChatCompletion(connection, model, input, system).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
  });

  const classifierRequest = Effect.fn("TextGenerators.classifierRequest")(function* (
    id: PurposeClassifier,
  ) {
    if (allowListed)
      return yield* new TextGeneratorRequestError({ detail: "Text generators disabled." });
    if (typeof id !== "string") {
      return HttpClientRequest.post("http://localhost/v1/systemone");
    }
    const config = yield* readConfig(id);
    if (
      !config?.enabled ||
      config.kind !== "openaiCompatible" ||
      config.baseUrl.replace(/\/$/u, "") !== "https://api.typesafe.ai/v1" ||
      !config.apiKey
    ) {
      return yield* new TextGeneratorRequestError({
        detail: "Thread classification requires an enabled TypeSafe connection.",
      });
    }
    const { apiKey } = yield* connect(config);
    return HttpClientRequest.post("https://api.typesafe.ai/v1/systemone").pipe(
      HttpClientRequest.bearerToken(apiKey),
    );
  });

  const classifyPurpose = Effect.fn("TextGenerators.classifyPurpose")(function* (
    id: PurposeClassifier,
    state: PurposeEvidence,
  ) {
    const questions = { transition: transitionQuestion(state.paused !== null) };
    const request = (yield* classifierRequest(id)).pipe(
      HttpClientRequest.bodyJsonUnsafe({ model: "jev-1.13.0", state, questions }),
    );
    const result = yield* sendJson(
      "Jev",
      request,
      Schema.Struct({ answers: Schema.Struct({ transition: PurposeChoice }) }),
    ).pipe(
      Effect.provide(
        typeof id === "string"
          ? Layer.succeed(HttpClient.HttpClient, http)
          : NodeHttpClient.layerNodeHttpOptions({ socketPath: id.socketPath }),
      ),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(new TextGeneratorRequestError({ detail: "Jev timed out." })),
      }),
    );
    const answer = result.answers.transition;
    if (!Object.hasOwn(questions.transition.criteria, answer.choice))
      return yield* new TextGeneratorRequestError({ detail: "Invalid thread classification." });
    return answer;
  });
  return TextGenerators.of({ runner, listModels, localQwen, classifyPurpose });
});

export const layer = Layer.effect(TextGenerators, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);
