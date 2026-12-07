/**
 * The context-agent app's accounts over its HTTP API: read from `/api/accounts` and `/api/models`
 * into T3's contract, and changed by T3's account commands. Nothing is kept here; every answer is
 * the app's.
 *
 * @module provider-context-agent/server/settings/engineAccounts
 */
import {
  ContextAgentAccountCommand,
  ContextAgentAccountCommandResult,
  ContextAgentAccountError,
  type ContextAgentAccounts,
  type ContextAgentDefaultModelChoice,
  type ContextAgentEndpointModel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { engineMcpUrl } from "../engineMcpServer.ts";
import { engineRefusalMessage } from "../engineRefusals.ts";
import { normalizeAppUrl, REQUEST_TIMEOUT } from "../status.ts";

const COMPATIBLE = "openai-compatible";
const AccountProvider = Schema.Literals(["openai", "anthropic", COMPATIBLE]);

const Levels = Schema.Struct({
  options: Schema.Array(Schema.String),
  default: Schema.optionalKey(Schema.String),
});

const SubscriptionAccountsView = Schema.TaggedStruct("subscription", {
  profiles: Schema.Array(
    Schema.Struct({ id: Schema.String, label: Schema.String, selected: Schema.Boolean }),
  ),
});

const EndpointModelView = Schema.Struct({
  id: Schema.String,
  contextWindow: Schema.Int,
  outputBudget: Schema.NullOr(Schema.Int),
  toolCalling: Schema.Boolean,
  imageInput: Schema.optionalKey(Schema.Boolean),
  /** The efforts the endpoint's model list published, for the model it names. */
  reasoning: Schema.optionalKey(Schema.Struct({ model: Schema.String, ...Levels.fields })),
  userReasoning: Schema.optionalKey(Levels),
});

const CompatibleAccountsView = Schema.TaggedStruct("compatible-endpoint", {
  accounts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      baseUrl: Schema.String,
      hasApiKey: Schema.Boolean,
      selected: Schema.Boolean,
      models: Schema.Array(EndpointModelView),
    }),
  ),
});

/** A provider's catalog, and the app's one global selection when it is this provider's. */
const ModelCatalogView = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      provider: AccountProvider,
      id: Schema.String,
      displayName: Schema.String,
      defaultReasoningEffort: Schema.String,
      supportedReasoningEfforts: Schema.Array(Schema.String),
    }),
  ),
  selected: Schema.NullOr(
    Schema.Struct({
      provider: AccountProvider,
      account: Schema.optionalKey(Schema.String),
      model: Schema.String,
      reasoningEffort: Schema.String,
    }),
  ),
});

const DiscoveredModels = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      imageInput: Schema.optionalKey(Schema.Boolean),
      contextWindow: Schema.optionalKey(Schema.Int),
      reasoning: Schema.optionalKey(Levels),
    }),
  ),
});

const TestPassed = Schema.Struct({ ok: Schema.Literal(true) });

const accountError = (reason: ContextAgentAccountError["reason"], message: string) =>
  new ContextAgentAccountError({ reason, message });

interface Answer {
  readonly status: number;
  readonly body: string;
}

/** One request to the app, answered with its status and body; no request detail is kept. */
const send = (httpClient: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  Effect.scoped(
    httpClient
      .execute(request)
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body): Answer => ({ status: response.status, body })),
        ),
      ),
  ).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.catchCause(() =>
      Effect.fail(accountError("unreachable", "The context-agent app did not answer.")),
    ),
  );

/** A 200 answer read with `schema`; any other status is the app's refusal. */
const accept =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (answer: Answer): Effect.Effect<S["Type"], ContextAgentAccountError> =>
    answer.status === 200
      ? Effect.fromOption(Schema.decodeOption(Schema.fromJsonString(schema))(answer.body), () =>
          accountError("refused", "The context-agent app's answer was unreadable."),
        )
      : Effect.fail(accountError("refused", engineRefusalMessage(answer.body)));

const endpointModel = (model: typeof EndpointModelView.Type): ContextAgentEndpointModel => ({
  id: model.id,
  contextWindow: model.contextWindow,
  outputBudget: model.outputBudget,
  toolCalling: model.toolCalling,
  ...(model.imageInput === undefined ? {} : { imageInput: model.imageInput }),
  // The app keeps the efforts of the model the list last named, which may be another.
  ...(model.reasoning !== undefined &&
  model.reasoning.model === model.id &&
  model.reasoning.options.length > 0
    ? {
        publishedReasoning: {
          options: model.reasoning.options,
          ...(model.reasoning.default === undefined ? {} : { default: model.reasoning.default }),
        },
      }
    : {}),
  ...(model.userReasoning === undefined ? {} : { userReasoning: model.userReasoning }),
});

/**
 * The app's accounts, its endpoints and its default model. A catalog the app refuses, as a
 * signed-out subscription's or a silent endpoint's, only offers no default model choices.
 */
export const readContextAgentAccounts = Effect.fn("contextAgent.readAccounts")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
) {
  const base = normalizeAppUrl(appUrl);
  const get = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    path: string,
  ) =>
    send(httpClient, HttpClientRequest.get(`${base}${path}`)).pipe(Effect.flatMap(accept(schema)));
  const [openai, anthropic, compatible] = yield* Effect.all(
    [
      get(SubscriptionAccountsView, "/api/accounts?provider=openai"),
      get(SubscriptionAccountsView, "/api/accounts?provider=anthropic"),
      get(CompatibleAccountsView, `/api/accounts?provider=${COMPATIBLE}`),
    ],
    { concurrency: "unbounded" },
  );
  const catalog = (query: string, endpointId: string | null) =>
    get(ModelCatalogView, `/api/models?${query}`).pipe(
      Effect.map((view) => ({ view, endpointId })),
      Effect.option,
    );
  const catalogs = (yield* Effect.all(
    [
      catalog("provider=openai", null),
      catalog("provider=anthropic", null),
      ...compatible.accounts.map((endpoint) =>
        catalog(`provider=${COMPATIBLE}&account=${encodeURIComponent(endpoint.id)}`, endpoint.id),
      ),
    ],
    { concurrency: "unbounded" },
  )).flatMap(Option.toArray);
  // Only the catalog of the selection's own provider answers it; the others answer null.
  const selected = catalogs.find(({ view }) => view.selected !== null)?.view.selected ?? null;
  return {
    subscriptions: [
      { provider: "openai", accounts: openai.profiles },
      { provider: "anthropic", accounts: anthropic.profiles },
    ],
    endpoints: compatible.accounts.map((endpoint) => ({
      id: endpoint.id,
      label: endpoint.label,
      baseUrl: endpoint.baseUrl,
      hasApiKey: endpoint.hasApiKey,
      selected: endpoint.selected,
      models: endpoint.models.map(endpointModel),
    })),
    defaultModel:
      selected === null
        ? null
        : {
            provider: selected.provider,
            // A subscription selection may name its account; only an endpoint's is shown.
            endpointId: selected.provider === COMPATIBLE ? (selected.account ?? null) : null,
            model: selected.model,
            reasoningEffort: selected.reasoningEffort,
          },
    defaultModelChoices: catalogs.flatMap(({ view, endpointId }) =>
      view.models.map((model): ContextAgentDefaultModelChoice => ({
        provider: model.provider,
        endpointId,
        model: model.id,
        displayName: model.displayName,
        reasoningEfforts: model.supportedReasoningEfforts,
        defaultReasoningEffort: model.defaultReasoningEffort,
      })),
    ),
  } satisfies ContextAgentAccounts;
});

const results = ContextAgentAccountCommandResult.cases;

/** Carries out one account command in the app; a change's result reaches clients as an update. */
export const runContextAgentAccountCommand = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  command: ContextAgentAccountCommand,
): Effect.Effect<ContextAgentAccountCommandResult, ContextAgentAccountError> => {
  const base = normalizeAppUrl(appUrl);
  const post = (path: string, body: object) =>
    send(
      httpClient,
      HttpClientRequest.post(`${base}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
    );
  /** The app answers a change with the provider's accounts, which the subscription re-reads. */
  const change = (body: object) =>
    post("/api/accounts", body).pipe(
      Effect.flatMap((answer) =>
        answer.status === 200
          ? Effect.succeed(results.Changed.make({}))
          : Effect.fail(accountError("refused", engineRefusalMessage(answer.body))),
      ),
    );
  return Match.valueTags(command, {
    SelectAccount: ({ provider, accountId }) => change({ provider, intent: "select", accountId }),
    RenameAccount: ({ provider, accountId, label }) =>
      change({ provider, intent: "rename", accountId, label }),
    RemoveAccount: ({ provider, accountId }) => change({ provider, intent: "remove", accountId }),
    ConnectEndpoint: ({ endpointId, baseUrl, apiKey }) =>
      // The key travels over plain HTTP, so only to an app on this machine.
      typeof apiKey === "string" && Option.isNone(engineMcpUrl(appUrl))
        ? Effect.fail(
            accountError(
              "not_loopback",
              "A key is passed only to a context-agent app on this machine. Change it where the app runs.",
            ),
          )
        : change({
            provider: COMPATIBLE,
            intent: "connect",
            accountId: endpointId,
            baseUrl,
            ...(apiKey === undefined ? {} : { apiKey }),
          }),
    SaveEndpointModel: ({ endpointId, model }) =>
      change({ provider: COMPATIBLE, intent: "save-model", accountId: endpointId, model }),
    RemoveEndpointModel: ({ endpointId, modelId }) =>
      change({ provider: COMPATIBLE, intent: "remove-model", accountId: endpointId, modelId }),
    TestEndpointModel: ({ endpointId, modelId }) =>
      post("/api/accounts", {
        provider: COMPATIBLE,
        intent: "test",
        accountId: endpointId,
        modelId,
      }).pipe(Effect.flatMap(accept(TestPassed)), Effect.as(results.Tested.make({}))),
    DiscoverEndpointModels: ({ endpointId }) =>
      post("/api/accounts", {
        provider: COMPATIBLE,
        intent: "discover",
        accountId: endpointId,
      }).pipe(
        Effect.flatMap(accept(DiscoveredModels)),
        Effect.map(({ models }) => results.Discovered.make({ models })),
      ),
    SelectDefaultModel: Effect.fn("contextAgent.selectDefaultModel")(function* ({
      provider,
      endpointId,
      model,
      reasoningEffort,
    }: typeof ContextAgentAccountCommand.cases.SelectDefaultModel.Type) {
      // The app runs an endpoint's model on its selected endpoint.
      if (provider === COMPATIBLE) {
        if (endpointId === null)
          return yield* accountError("refused", "Choose the endpoint the model is registered on.");
        yield* change({ provider, intent: "select", accountId: endpointId });
      }
      const answer = yield* post(`/api/models/${encodeURIComponent(model)}`, {
        provider,
        ...(reasoningEffort === "" ? {} : { reasoningEffort }),
      });
      if (answer.status !== 200)
        return yield* accountError("refused", engineRefusalMessage(answer.body));
      return results.Changed.make({});
    }),
  });
};
