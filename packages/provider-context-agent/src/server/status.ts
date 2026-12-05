/**
 * The app answers its own status over HTTP (`GET /api/models?provider=…`, `GET /api/auth`).
 * The probe also keeps which T3 model slug is which engine selection, for the adapter.
 */
import type { ServerProviderAuth, ServerProviderModel } from "@t3tools/contracts";
import type { ContextAgentSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  buildServerProvider,
  providerModelsFromSettings,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";

import {
  CONTEXT_AGENT_DEFAULT_MODEL_SLUG,
  CONTEXT_AGENT_DRIVER_KIND,
  CONTEXT_AGENT_EFFORT_OPTION_DESCRIPTOR,
  CONTEXT_AGENT_SUPPORTED_RUNTIME_MODES,
} from "./acpSupport.ts";

const CONTEXT_AGENT_MODEL_CAPABILITIES = createModelCapabilities({
  optionDescriptors: [CONTEXT_AGENT_EFFORT_OPTION_DESCRIPTOR],
});

const EngineModelSchema = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  provider: Schema.String,
  account: Schema.optional(Schema.String),
  defaultReasoningEffort: Schema.optional(Schema.String),
  supportedReasoningEfforts: Schema.optional(Schema.Array(Schema.String)),
});
type EngineModel = typeof EngineModelSchema.Type;

const EngineModelSelectionSchema = Schema.Struct({
  provider: Schema.String,
  model: Schema.String,
  reasoningEffort: Schema.optional(Schema.String),
  account: Schema.optional(Schema.String),
});
type EngineModelSelection = typeof EngineModelSelectionSchema.Type;

const EngineModelsResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(EngineModelSchema),
    selected: Schema.optional(Schema.NullOr(EngineModelSelectionSchema)),
  }),
);
type EngineCatalogResponse = typeof EngineModelsResponseSchema.Type;
const decodeEngineModelsResponse = Schema.decodeUnknownOption(EngineModelsResponseSchema);

/** `GET /api/auth` answers the sign-in state of the provider the app currently runs on. */
const EngineAuthStateSchema = Schema.Literals(["signed-out", "pending", "signed-in", "error"]);
type EngineAuthState = typeof EngineAuthStateSchema.Type;
const EngineAuthResponseSchema = Schema.fromJsonString(
  Schema.Struct({ _tag: EngineAuthStateSchema, provider: Schema.String }),
);
const decodeEngineAuthResponse = Schema.decodeUnknownOption(EngineAuthResponseSchema);

/** The engine selection a T3 model slug maps to, taken from the `/api/models` probe. */
export interface ContextAgentEngineModel {
  readonly provider: string;
  readonly model: string;
  readonly account?: string;
  readonly defaultReasoningEffort?: string;
}

/** Engine catalog by T3 model slug, as the status probe last saw it. */
export type ContextAgentEngineCatalog = ReadonlyMap<string, ContextAgentEngineModel>;

/** Body of `POST /api/sessions/:id/model`: the engine selection, or null to follow the app. */
export type ContextAgentSessionModel = {
  readonly model: null | {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
    readonly account?: string;
  };
};

const REQUEST_TIMEOUT = "30 seconds";

const normalizeAppUrl = (appUrl: string): string => appUrl.trim().replace(/\/+$/, "");

const fetchText = Effect.fn("contextAgent.fetchText")(function* (
  httpClient: HttpClient.HttpClient,
  url: string,
) {
  return yield* Effect.scoped(
    httpClient.execute(HttpClientRequest.get(url)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
    ),
  ).pipe(Effect.timeout(REQUEST_TIMEOUT));
});

/** The providers the app can run on; `GET /api/models` lists one provider's models at a time. */
const ENGINE_PROVIDERS = ["openai", "anthropic", "openai-compatible"] as const;

/** One provider's catalog, or none when it is signed out, unreachable or answered unusable JSON. */
const fetchProviderModels = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  provider: string,
): Effect.Effect<Option.Option<EngineCatalogResponse>> =>
  fetchText(
    httpClient,
    `${normalizeAppUrl(appUrl)}/api/models?provider=${encodeURIComponent(provider)}`,
  ).pipe(
    Effect.map((text) => decodeEngineModelsResponse(text)),
    Effect.catchCause(() => Effect.succeedNone),
  );

/** Every signed-in provider's models as one catalog, or none when no provider answered. */
const fetchEngineModels = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
): Effect.Effect<Option.Option<EngineCatalogResponse>> =>
  Effect.forEach(
    ENGINE_PROVIDERS,
    (provider) => fetchProviderModels(httpClient, appUrl, provider),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((answers) => {
      const catalogs = answers.flatMap((answer) => (Option.isSome(answer) ? [answer.value] : []));
      return catalogs.length === 0
        ? Option.none()
        : Option.some({
            models: catalogs.flatMap((catalog) => catalog.models),
            // The selection is the app's one global choice; every catalog repeats it.
            selected: catalogs.find((catalog) => catalog.selected != null)?.selected ?? null,
          });
    }),
  );

/** The app's sign-in state, or none when it is unreachable or answered unusable JSON. */
const fetchEngineAuth = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
): Effect.Effect<Option.Option<EngineAuthState>> =>
  fetchText(httpClient, `${normalizeAppUrl(appUrl)}/api/auth`).pipe(
    Effect.map((text) => Option.map(decodeEngineAuthResponse(text), (auth) => auth._tag)),
    Effect.catchCause(() => Effect.succeedNone),
  );

function contextAgentAuth(state: Option.Option<EngineAuthState>): {
  readonly auth: ServerProviderAuth;
  readonly message?: string;
} {
  if (Option.isNone(state)) {
    return {
      auth: { status: "unknown" },
      message: "The context-agent app's sign-in state could not be determined.",
    };
  }
  switch (state.value) {
    case "signed-in":
      return { auth: { status: "authenticated" } };
    case "signed-out":
      return { auth: { status: "unauthenticated" } };
    case "pending":
      return {
        auth: { status: "unknown" },
        message: "The context-agent app is still signing in.",
      };
    case "error":
      return {
        auth: { status: "unknown" },
        message: "The context-agent app reported an authentication error.",
      };
  }
}

const FALLBACK_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: CONTEXT_AGENT_DEFAULT_MODEL_SLUG,
    name: "Default",
    isCustom: false,
    isDefault: true,
    capabilities: CONTEXT_AGENT_MODEL_CAPABILITIES,
  },
];

const engineModels = (
  catalogModels: ReadonlyArray<EngineModel>,
  selected: EngineModelSelection | null,
): ReadonlyArray<ServerProviderModel> =>
  catalogModels.length === 0
    ? FALLBACK_BUILT_IN_MODELS
    : catalogModels.map((model) => ({
        slug: model.id,
        name: model.displayName,
        isCustom: false,
        ...(selected !== null && model.id === selected.model ? { isDefault: true } : {}),
        capabilities: CONTEXT_AGENT_MODEL_CAPABILITIES,
      }));

const snapshot = (
  settings: ContextAgentSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  builtInModels: ReadonlyArray<ServerProviderModel> = FALLBACK_BUILT_IN_MODELS,
): ServerProviderDraft => ({
  ...buildServerProvider({
    driver: CONTEXT_AGENT_DRIVER_KIND,
    presentation: {
      displayName: "context-agent",
      showInteractionModeToggle: false,
      supportedRuntimeModes: CONTEXT_AGENT_SUPPORTED_RUNTIME_MODES,
    },
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(
      builtInModels,
      settings.customModels,
      CONTEXT_AGENT_MODEL_CAPABILITIES,
    ),
    probe,
  }),
  supportsTextGeneration: false,
});

export const buildInitialContextAgentSnapshot = (
  settings: ContextAgentSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, (now) =>
    snapshot(settings, DateTime.formatIso(now), {
      installed: settings.enabled,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking the context-agent app..."
        : "context-agent is disabled in T3 Code settings.",
    }),
  );

/**
 * Asks the app's HTTP API for its model catalog and sign-in state. Both
 * requests failing means the app is not reachable; a failing catalog alone
 * keeps the last learned slug map and falls back to the "Default" model.
 */
export const checkContextAgentProviderStatus = Effect.fn("checkContextAgentProviderStatus")(
  function* (
    settings: ContextAgentSettings,
    httpClient: HttpClient.HttpClient,
    engineCatalog: Ref.Ref<ContextAgentEngineCatalog>,
  ): Effect.fn.Return<ServerProviderDraft, never> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!settings.enabled) {
      return snapshot(settings, checkedAt, {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "context-agent is disabled in T3 Code settings.",
      });
    }

    const appUrl = settings.appUrl;
    const models = yield* fetchEngineModels(httpClient, appUrl);
    const authState = yield* fetchEngineAuth(httpClient, appUrl);

    if (Option.isNone(models) && Option.isNone(authState)) {
      return snapshot(settings, checkedAt, {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "The context-agent app is not reachable. Start the app to use this provider.",
      });
    }

    const catalog = Option.getOrNull(models);
    if (catalog !== null) {
      yield* Ref.set(
        engineCatalog,
        new Map(
          catalog.models.map((model): readonly [string, ContextAgentEngineModel] => [
            model.id,
            {
              provider: model.provider,
              model: model.id,
              ...(model.account === undefined ? {} : { account: model.account }),
              ...(model.defaultReasoningEffort === undefined
                ? {}
                : { defaultReasoningEffort: model.defaultReasoningEffort }),
            } satisfies ContextAgentEngineModel,
          ]),
        ),
      );
    }

    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version: null,
        status: "ready",
        ...contextAgentAuth(authState),
      },
      engineModels(catalog?.models ?? [], catalog?.selected ?? null),
    );
  },
);

/** Applies a session's model selection on the engine side. */
export const postContextAgentSessionModel = Effect.fn("contextAgent.postSessionModel")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  selection: ContextAgentSessionModel,
) {
  yield* Effect.scoped(
    httpClient
      .execute(
        HttpClientRequest.post(
          `${normalizeAppUrl(appUrl)}/api/sessions/${encodeURIComponent(sessionId)}/model`,
        ).pipe(HttpClientRequest.bodyJsonUnsafe(selection)),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
      ),
  ).pipe(Effect.timeout(REQUEST_TIMEOUT));
});
