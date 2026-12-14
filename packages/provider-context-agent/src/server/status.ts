/**
 * The app answers its own status over HTTP (`GET /api/models?provider=…`, `GET /api/auth`,
 * `GET /api/accounts/quota?provider=…`).
 * The probe also keeps which T3 model slug is which engine selection, for the adapter.
 */
import type {
  ServerProviderAuth,
  ServerProviderModel,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ContextAgentSettings } from "../settings.ts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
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
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  CONTEXT_AGENT_DEFAULT_MODEL_SLUG,
  CONTEXT_AGENT_SLASH_COMMANDS,
  CONTEXT_AGENT_DRIVER_KIND,
  contextAgentEffortDescriptor,
  CONTEXT_AGENT_SUPPORTED_RUNTIME_MODES,
} from "./acpSupport.ts";
import type { ContextAgentAppUnavailableError } from "./engineApp.ts";
import { engineUnion, JsonTaggedUnion } from "./engineUnion.ts";

/** The app's own selection and custom slugs follow the app, so they offer no effort choice. */
const CONTEXT_AGENT_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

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
const decodeEngineModelsResponse = Schema.decodeUnknownOption(EngineModelsResponseSchema);

/** `GET /api/accounts?provider=openai-compatible`: the endpoints the app has registered. */
const EngineAccountsResponseSchema = Schema.fromJsonString(
  Schema.Struct({
    accounts: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        baseUrl: Schema.optional(Schema.String),
        models: Schema.optional(Schema.Array(Schema.Unknown)),
      }),
    ),
  }),
);
const decodeEngineAccountsResponse = Schema.decodeUnknownOption(EngineAccountsResponseSchema);

const LEGACY_BRIDGE_ENDPOINT_LABEL = "T3 Providers";
const LEGACY_BRIDGE_URL_SUFFIX = "/api/context-agent/bridge/v1";

/** Legacy endpoints created by the removed T3 model bridge are hidden and purged automatically. */
export const isLegacyBridgeEndpoint = (endpoint: {
  readonly label: string;
  readonly baseUrl?: string | undefined;
}): boolean =>
  endpoint.label === LEGACY_BRIDGE_ENDPOINT_LABEL ||
  (endpoint.baseUrl?.endsWith(LEGACY_BRIDGE_URL_SUFFIX) ?? false);

/** A catalog model as T3 lists it: a slug unique across providers and endpoints, and its name. */
interface CatalogModel extends EngineModel {
  readonly slug: string;
  readonly name: string;
}

interface EngineCatalogResponse {
  readonly models: ReadonlyArray<CatalogModel>;
  readonly selected: EngineModelSelection | null;
}

/** `GET /api/auth` answers the sign-in state of the provider the app currently runs on. */
const EngineAuthSchema = engineUnion(["signed-out", "pending", "signed-in", "error"], {
  provider: Schema.String,
});
type EngineAuth = typeof EngineAuthSchema.Type;
const EngineAuthResponseSchema = Schema.fromJsonString(EngineAuthSchema);
const decodeEngineAuthResponse = Schema.decodeUnknownOption(EngineAuthResponseSchema);

/** The engine selection a T3 model slug maps to, taken from the `/api/models` probe. */
export interface ContextAgentEngineModel {
  readonly provider: string;
  readonly model: string;
  readonly account?: string;
  readonly defaultReasoningEffort?: string;
  readonly supportedReasoningEfforts: ReadonlyArray<string>;
}

/** Engine catalog by T3 model slug, as the status probe last saw it. */
export type ContextAgentEngineCatalog = ReadonlyMap<string, ContextAgentEngineModel>;

/** Body of `POST /api/sessions/:id/model`: the engine selection, or null to follow the app. */
export type ContextAgentSessionModel = {
  readonly model: null | {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort: string;
    readonly account?: string;
  };
};

export const REQUEST_TIMEOUT = "30 seconds";

export const normalizeAppUrl = (appUrl: string): string => appUrl.trim().replace(/\/+$/, "");

export const fetchText = Effect.fn("contextAgent.fetchText")(function* (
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

/** The engine's executable is neither the configured file nor on PATH, so no session can open. */
export class ContextAgentExecutableMissingError extends Schema.TaggedError<ContextAgentExecutableMissingError>()(
  "ContextAgentExecutableMissingError",
  { command: Schema.String },
) {
  override get message(): string {
    return `The context-agent executable \`${this.command}\` was not found. Install context-agent, or set its path in the provider settings.`;
  }
}

/** The engine's executable as the bridge's spawn finds it, with the same environment. */
export const findContextAgentExecutable = Effect.fn("contextAgent.findExecutable")(function* (
  command: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<string, ContextAgentExecutableMissingError, FileSystem.FileSystem | Path.Path> {
  const executable = yield* resolveCommandPath(command, { env: environment });
  return executable ?? (yield* new ContextAgentExecutableMissingError({ command }));
});

/** The providers that run on a signed-in account; their model ids are unique across both. */
const SUBSCRIPTION_PROVIDERS = ["openai", "anthropic"] as const;
const COMPATIBLE_PROVIDER = "openai-compatible";

/** One catalog of the app, or none when it is signed out, unreachable or answered unusable JSON. */
const fetchCatalog = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  provider: string,
  account?: { readonly id: string; readonly label: string },
): Effect.Effect<Option.Option<EngineCatalogResponse>> =>
  fetchText(
    httpClient,
    `${normalizeAppUrl(appUrl)}/api/models?provider=${encodeURIComponent(provider)}${
      account === undefined ? "" : `&account=${encodeURIComponent(account.id)}`
    }`,
  ).pipe(
    Effect.map((text) =>
      Option.map(decodeEngineModelsResponse(text), (catalog) => ({
        selected: catalog.selected ?? null,
        models: catalog.models.map((model): CatalogModel =>
          account === undefined
            ? { ...model, slug: model.id, name: model.displayName }
            : {
                ...model,
                // The same model id can be registered on two endpoints.
                account: account.id,
                slug: `${account.id}:${model.id}`,
                name: `${model.displayName} (${account.label})`,
              },
        ),
      })),
    ),
    Effect.catchCause(() => Effect.succeedNone),
  );

const removeLegacyBridgeEndpoint = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  accountId: string,
) =>
  Effect.scoped(
    httpClient.execute(
      HttpClientRequest.post(`${normalizeAppUrl(appUrl)}/api/accounts`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          provider: COMPATIBLE_PROVIDER,
          intent: "remove",
          accountId,
        }),
      ),
    ),
  ).pipe(Effect.timeout(REQUEST_TIMEOUT), Effect.ignore);

/** Each registered compatible endpoint's catalog; a selection there names its endpoint. */
const fetchCompatibleCatalogs = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  fetchText(
    httpClient,
    `${normalizeAppUrl(appUrl)}/api/accounts?provider=${COMPATIBLE_PROVIDER}`,
  ).pipe(
    Effect.map((text) =>
      Option.match(decodeEngineAccountsResponse(text), {
        onNone: () => [],
        onSome: (answer) => answer.accounts,
      }),
    ),
    Effect.catchCause(() => Effect.succeed([])),
    Effect.flatMap((accounts) => {
      const legacy = accounts.filter(isLegacyBridgeEndpoint);
      const kept = accounts.filter(
        (account) =>
          !isLegacyBridgeEndpoint(account) &&
          (account.models === undefined || account.models.length > 0),
      );
      return Effect.forEach(
        legacy,
        (account) => removeLegacyBridgeEndpoint(httpClient, appUrl, account.id),
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.andThen(
          Effect.forEach(
            kept,
            (account) => fetchCatalog(httpClient, appUrl, COMPATIBLE_PROVIDER, account),
            { concurrency: "unbounded" },
          ),
        ),
      );
    }),
  );

/** Every usable provider's models as one catalog, or none when no catalog answered. */
const fetchEngineModels = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
): Effect.Effect<Option.Option<EngineCatalogResponse>> =>
  Effect.all(
    [
      Effect.forEach(
        SUBSCRIPTION_PROVIDERS,
        (provider) => fetchCatalog(httpClient, appUrl, provider),
        { concurrency: "unbounded" },
      ),
      fetchCompatibleCatalogs(httpClient, appUrl),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((answers) => {
      const catalogs = answers
        .flat()
        .flatMap((answer) => (Option.isSome(answer) ? [answer.value] : []));
      return catalogs.length === 0
        ? Option.none()
        : Option.some({
            models: catalogs.flatMap((catalog) => catalog.models),
            // The selection is the app's one global choice; every catalog repeats it.
            selected: catalogs.find((catalog) => catalog.selected !== null)?.selected ?? null,
          });
    }),
  );

const DEV_PLACEHOLDER_VERSION = "0.0.0-dev";

/** `GET /api/version`: the app's release, as its build named it. */
const decodeEngineVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ release: Schema.String })),
);

/** The app's release, or null when it does not answer one (an app older than the endpoint). */
const fetchEngineVersion = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  pinnedVersion: Option.Option<string>,
): Effect.Effect<string | null> =>
  fetchText(httpClient, `${normalizeAppUrl(appUrl)}/api/version`).pipe(
    Effect.map((text) =>
      Option.getOrNull(
        Option.map(decodeEngineVersion(text), (answer) =>
          answer.release === DEV_PLACEHOLDER_VERSION && Option.isSome(pinnedVersion)
            ? pinnedVersion.value
            : answer.release,
        ),
      ),
    ),
    Effect.catchCause(() => Effect.succeed(null)),
  );

/** The app's sign-in state, or none when it is unreachable or answered unusable JSON. */
const fetchEngineAuth = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
): Effect.Effect<Option.Option<EngineAuth>> =>
  fetchText(httpClient, `${normalizeAppUrl(appUrl)}/api/auth`).pipe(
    Effect.map(decodeEngineAuthResponse),
    Effect.catchCause(() => Effect.succeedNone),
  );

interface AuthView {
  readonly auth: ServerProviderAuth;
  readonly message?: string;
}

/** Only a subscription account can be signed out; an endpoint is removed from the app's accounts. */
function contextAgentAuth(state: Option.Option<EngineAuth>, hasModels: boolean): AuthView {
  if (Option.isNone(state)) {
    return {
      auth: { status: "unknown" },
      message: "The context-agent app's sign-in state could not be determined.",
    };
  }
  return EngineAuthSchema.match(state.value, {
    "signed-in": ({ provider }): AuthView => ({
      auth: {
        status: "authenticated",
        canLogout: SUBSCRIPTION_PROVIDERS.some((subscription) => subscription === provider),
      },
    }),
    "signed-out": (): AuthView => ({
      auth: { status: "unauthenticated" },
      ...(hasModels
        ? {}
        : {
            message:
              "Connect a ChatGPT or Claude account, or register an OpenAI-compatible endpoint in Accounts below to start using context-agent.",
          }),
    }),
    pending: (): AuthView => ({
      auth: { status: "unknown" },
      message: "The context-agent app is still signing in.",
    }),
    error: (): AuthView => ({
      auth: { status: "unknown" },
      message: "The context-agent app reported an authentication error.",
    }),
  });
}

/** `GET /api/accounts/quota?provider=…`: each profile's windows as its provider reports them. */
const EngineQuotaWindowSchema = Schema.Struct({
  name: Schema.String,
  usedPercent: Schema.Finite,
  windowSeconds: Schema.NullOr(Schema.Finite),
  resetsAt: Schema.NullOr(Schema.String),
});
type EngineQuotaWindow = typeof EngineQuotaWindowSchema.Type;
const EngineQuotaSchema = JsonTaggedUnion({
  observed: { windows: Schema.Array(EngineQuotaWindowSchema) },
  // The last observation, kept after a newer lookup failed.
  stale: { windows: Schema.Array(EngineQuotaWindowSchema) },
  unavailable: { reason: Schema.String },
});
const EngineQuotaReportSchema = Schema.fromJsonString(
  Schema.Struct({
    accounts: Schema.Array(
      Schema.Struct({
        selected: Schema.Boolean,
        quota: EngineQuotaSchema,
      }),
    ),
  }),
);
const decodeEngineQuotaReport = Schema.decodeUnknownOption(EngineQuotaReportSchema);

type SubscriptionProvider = (typeof SUBSCRIPTION_PROVIDERS)[number];
const SUBSCRIPTION_NAMES = {
  openai: "ChatGPT",
  anthropic: "Claude",
} satisfies Record<SubscriptionProvider, string>;

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const MONTH_SECONDS = 30 * 24 * 60 * 60;
const WINDOW_KIND_LABELS = {
  session: "Session",
  weekly: "Weekly",
  monthly: "Monthly",
} satisfies Record<Exclude<ServerProviderUsageWindow["kind"], "other">, string>;

/** A subscription whose models the catalog offers, with the app's answer about its quota. */
export interface ContextAgentSubscriptionQuota {
  readonly provider: SubscriptionProvider;
  /** The T3 slugs of the subscription's models; its limits block only these. */
  readonly modelIds: ReadonlyArray<string>;
  /** The body of the app's answer, or none when it did not answer. */
  readonly answer: Option.Option<string>;
}

/** The subscriptions the catalog offers models of: compatible endpoints have no quota. */
export const contextAgentSubscriptions = (
  catalog: ContextAgentEngineCatalog,
): ReadonlyArray<Omit<ContextAgentSubscriptionQuota, "answer">> =>
  SUBSCRIPTION_PROVIDERS.flatMap((provider) => {
    const modelIds = [...catalog].flatMap(([slug, model]) =>
      model.provider === provider ? [slug] : [],
    );
    return modelIds.length === 0 ? [] : [{ provider, modelIds }];
  });

const isoDate = (value: string | null): string | undefined =>
  value === null
    ? undefined
    : Option.getOrUndefined(Option.map(DateTime.make(value), DateTime.formatIso));

function usageWindow(
  subscription: Omit<ContextAgentSubscriptionQuota, "answer">,
  window: EngineQuotaWindow,
): ServerProviderUsageWindow {
  const seconds = window.windowSeconds;
  const kind: ServerProviderUsageWindow["kind"] =
    seconds === null
      ? "other"
      : seconds >= MONTH_SECONDS
        ? "monthly"
        : seconds >= WEEK_SECONDS
          ? "weekly"
          : "session";
  const resetsAt = isoDate(window.resetsAt);
  return {
    id: `${subscription.provider}.${window.name}`,
    kind,
    label: `${kind === "other" ? window.name : WINDOW_KIND_LABELS[kind]} · ${SUBSCRIPTION_NAMES[subscription.provider]}`,
    modelIds: subscription.modelIds,
    usedPercent: clampPercent(window.usedPercent),
    ...(seconds === null ? {} : { windowDurationMins: Math.max(0, Math.round(seconds / 60)) }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

/** The windows a subscription's profile reports, or why they are unknown. */
type ProfileQuota = Data.TaggedEnum<{
  known: { readonly windows: ReadonlyArray<ServerProviderUsageWindow> };
  unknown: { readonly message: string };
}>;
const ProfileQuota = Data.taggedEnum<ProfileQuota>();

/**
 * The windows of the profile a subscription's models run on, the selected one, or why they are
 * unknown. None when no profile is selected.
 */
function selectedProfileQuota(
  subscription: ContextAgentSubscriptionQuota,
): Option.Option<ProfileQuota> {
  const name = SUBSCRIPTION_NAMES[subscription.provider];
  const unread = ProfileQuota.unknown({
    message: `The context-agent app could not read the ${name} usage limits.`,
  });
  const report = Option.flatMap(subscription.answer, decodeEngineQuotaReport);
  if (Option.isNone(report)) return Option.some(unread);
  const selected = report.value.accounts.find((account) => account.selected);
  if (selected === undefined) return Option.none();
  const known = ({ windows }: { readonly windows: ReadonlyArray<EngineQuotaWindow> }) =>
    ProfileQuota.known({ windows: windows.map((window) => usageWindow(subscription, window)) });
  return Option.some(
    EngineQuotaSchema.match(selected.quota, {
      observed: known,
      stale: known,
      unavailable: ({ reason }) =>
        reason === "credential_expired"
          ? ProfileQuota.unknown({ message: `Sign in to ${name} again to see its usage limits.` })
          : unread,
    }),
  );
}

/**
 * The usage limits of the profile each offered subscription runs on, each window scoped to its
 * subscription's models. None when no subscription is offered; a quota the app cannot read
 * leaves the limits unread, never the provider failing.
 */
export function contextAgentUsageLimits(input: {
  readonly checkedAt: string;
  readonly subscriptions: ReadonlyArray<ContextAgentSubscriptionQuota>;
}): ServerProviderUsageLimits | undefined {
  const quotas = input.subscriptions.flatMap((subscription) =>
    Option.toArray(selectedProfileQuota(subscription)),
  );
  if (quotas.length === 0) return undefined;
  const windows = quotas.flatMap(
    ProfileQuota.$match({ known: ({ windows }) => windows, unknown: () => [] }),
  );
  const unknown = quotas.flatMap(
    ProfileQuota.$match({ known: () => [], unknown: ({ message }) => [message] }),
  );
  return windows.length === 0 && unknown.length > 0
    ? makeUnavailableUsageLimits({
        checkedAt: input.checkedAt,
        reason: "probeFailed",
        message: unknown.join(" "),
      })
    : makeUsageLimits({ checkedAt: input.checkedAt, windows });
}

/** A quota the app has to ask the provider for may be slow; it must not hold up the status. */
const QUOTA_TIMEOUT = "10 seconds";

const fetchUsageLimits = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  catalog: ContextAgentEngineCatalog,
  checkedAt: string,
): Effect.Effect<ServerProviderUsageLimits | undefined> =>
  Effect.forEach(
    contextAgentSubscriptions(catalog),
    (subscription) =>
      fetchText(
        httpClient,
        `${normalizeAppUrl(appUrl)}/api/accounts/quota?provider=${subscription.provider}`,
      ).pipe(
        Effect.timeout(QUOTA_TIMEOUT),
        Effect.asSome,
        Effect.catchCause(() => Effect.succeedNone),
        Effect.map((answer): ContextAgentSubscriptionQuota => ({ ...subscription, answer })),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((subscriptions) => contextAgentUsageLimits({ checkedAt, subscriptions })));

/**
 * Reads only the usage limits of the subscriptions listed in the last probed `engineCatalog`,
 * without re-probing models, compatible endpoints, or auth state.
 */
export const checkContextAgentUsageLimits = Effect.fn("checkContextAgentUsageLimits")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: Effect.Effect<string, ContextAgentAppUnavailableError>,
  engineCatalog: Ref.Ref<ContextAgentEngineCatalog>,
): Effect.fn.Return<ServerProviderUsageLimits | undefined, never> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const catalog = yield* Ref.get(engineCatalog);
  if (contextAgentSubscriptions(catalog).length === 0) return undefined;
  const app = yield* Effect.result(appUrl);
  if (Result.isFailure(app)) return undefined;
  return yield* fetchUsageLimits(httpClient, app.success, catalog, checkedAt);
});

const FALLBACK_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: CONTEXT_AGENT_DEFAULT_MODEL_SLUG,
    name: "Default",
    isCustom: false,
    isDefault: true,
    capabilities: CONTEXT_AGENT_MODEL_CAPABILITIES,
  },
];

const isSelected = (model: CatalogModel, selected: EngineModelSelection | null): boolean =>
  selected !== null &&
  model.provider === selected.provider &&
  model.id === selected.model &&
  (model.account === undefined || model.account === selected.account);

const engineModels = (
  catalogModels: ReadonlyArray<CatalogModel>,
  selected: EngineModelSelection | null,
): ReadonlyArray<ServerProviderModel> =>
  catalogModels.length === 0
    ? FALLBACK_BUILT_IN_MODELS
    : catalogModels.map((model) => ({
        slug: model.slug,
        name: model.name,
        isCustom: false,
        ...(isSelected(model, selected) ? { isDefault: true } : {}),
        capabilities: createModelCapabilities({
          optionDescriptors:
            model.supportedReasoningEfforts === undefined ||
            model.supportedReasoningEfforts.length === 0
              ? []
              : [
                  contextAgentEffortDescriptor(
                    model.supportedReasoningEfforts,
                    model.defaultReasoningEffort,
                  ),
                ],
        }),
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
    slashCommands: CONTEXT_AGENT_SLASH_COMMANDS,
    probe,
  }),
  supportsTextGeneration: true,
  // Accounts are added and endpoints registered through the provider's sign-in (`auth.ts`).
  setup: { canAuthenticate: true, canInstall: false },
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
        : "context-agent is disabled in Context Agent settings.",
    }),
  );

/**
 * Finds the engine's executable (or `engineInstall`'s notice while it downloads), then asks the
 * app, started when none runs, for its model catalog, sign-in state and quotas. The first two
 * failing means the app is not reachable; a failing catalog alone keeps the last learned slug map
 * and falls back to the "Default" model.
 */
export const checkContextAgentProviderStatus = Effect.fn("checkContextAgentProviderStatus")(
  function* (
    settings: ContextAgentSettings,
    httpClient: HttpClient.HttpClient,
    engineCatalog: Ref.Ref<ContextAgentEngineCatalog>,
    findExecutable: Effect.Effect<string, ContextAgentExecutableMissingError>,
    appUrl: Effect.Effect<string, ContextAgentAppUnavailableError>,
    engineInstall: Effect.Effect<
      Option.Option<{ readonly status: "warning" | "error"; readonly message: string }>
    > = Effect.succeedNone,
    pinnedVersion: Option.Option<string> = Option.none(),
  ): Effect.fn.Return<ServerProviderDraft, never> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const notInstalled = (status: "warning" | "error", message: string) =>
      snapshot(settings, checkedAt, {
        installed: false,
        version: null,
        status,
        auth: { status: "unknown" },
        message,
      });
    if (!settings.enabled) {
      return notInstalled("warning", "context-agent is disabled in Context Agent settings.");
    }

    const installing = yield* engineInstall;
    if (Option.isSome(installing)) {
      return notInstalled(installing.value.status, installing.value.message);
    }

    const missingExecutable = yield* Effect.match(findExecutable, {
      onFailure: (error) => error,
      onSuccess: () => undefined,
    });
    if (missingExecutable !== undefined) {
      return notInstalled("error", missingExecutable.message);
    }

    const unreachable = (message: string) =>
      snapshot(settings, checkedAt, {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message,
      });
    const app = yield* Effect.result(appUrl);
    if (Result.isFailure(app)) return unreachable(app.failure.message);
    const url = app.success;
    const models = yield* fetchEngineModels(httpClient, url);
    const authState = yield* fetchEngineAuth(httpClient, url);

    if (Option.isNone(models) && Option.isNone(authState)) {
      return unreachable(`The context-agent app at ${url} does not answer.`);
    }

    const catalog = Option.getOrNull(models);
    if (catalog !== null) {
      yield* Ref.set(
        engineCatalog,
        new Map(
          catalog.models.map((model): readonly [string, ContextAgentEngineModel] => [
            model.slug,
            {
              provider: model.provider,
              model: model.id,
              supportedReasoningEfforts: model.supportedReasoningEfforts ?? [],
              ...(model.account === undefined ? {} : { account: model.account }),
              ...(model.defaultReasoningEffort === undefined
                ? {}
                : { defaultReasoningEffort: model.defaultReasoningEffort }),
            } satisfies ContextAgentEngineModel,
          ]),
        ),
      );
    }
    const usageLimits = yield* fetchUsageLimits(
      httpClient,
      url,
      yield* Ref.get(engineCatalog),
      checkedAt,
    );
    const version = yield* fetchEngineVersion(httpClient, url, pinnedVersion);

    const catalogModels = catalog?.models ?? [];

    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "ready",
        ...contextAgentAuth(authState, catalogModels.length > 0),
        ...(usageLimits === undefined ? {} : { usageLimits }),
      },
      engineModels(catalogModels, catalog?.selected ?? null),
    );
  },
);

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

/**
 * The app's refusals of a Goal stop that leave no Goal running: the conversation has none, its Goal
 * already ended (stopped by an earlier close, too), or the app does not have the conversation.
 */
const isNothingToStop = Schema.is(
  Schema.Literals(["goal_missing", "goal_terminal", "session_not_found"]),
);

/** The app answered a Goal stop with neither the stop nor a reason no Goal runs. */
class ContextAgentGoalNotStopped extends Schema.TaggedError<ContextAgentGoalNotStopped>()(
  "ContextAgentGoalNotStopped",
  { status: Schema.Number, refusal: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return `The context-agent app did not stop the conversation's Goal (${this.status}${this.refusal === null ? "" : ` ${this.refusal}`}).`;
  }
}

/** `POST /api/sessions/:session`: the changes this client makes to the engine's conversation. */
const EngineSessionCommand = JsonTaggedUnion({
  Control: { workflowAction: Schema.Literal("stop") },
  Archive: { archived: Schema.Boolean },
  Rename: { title: Schema.String },
});
type EngineSessionCommand = typeof EngineSessionCommand.Type;
const encodeSessionCommand = Schema.encodeEffect(EngineSessionCommand);

/** `command` for the engine's conversation; this client's commands always encode. */
const sessionCommandRequest = (appUrl: string, sessionId: string, command: EngineSessionCommand) =>
  Effect.map(Effect.orDie(encodeSessionCommand(command)), (body) =>
    HttpClientRequest.post(
      `${normalizeAppUrl(appUrl)}/api/sessions/${encodeURIComponent(sessionId)}`,
    ).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
  );

/**
 * Settles the engine's conversation when its thread is archived or deleted: its Goal stops, then the
 * conversation is archived (the engine's delete would erase its memory). A stop the app did not take
 * fails before the archive; a Goal already ended, or none, counts as stopped, so retries are safe.
 */
export const postContextAgentSessionClosed = Effect.fn("contextAgent.postSessionClosed")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
) {
  const post = (command: EngineSessionCommand) =>
    Effect.scoped(
      sessionCommandRequest(appUrl, sessionId, command).pipe(
        Effect.flatMap(httpClient.execute),
        Effect.flatMap((response) =>
          Effect.map(response.text, (text) => ({ status: response.status, text })),
        ),
      ),
    ).pipe(Effect.timeout(REQUEST_TIMEOUT));
  const stop = yield* post(EngineSessionCommand.cases.Control.make({ workflowAction: "stop" }));
  if (stop.status < 200 || stop.status >= 300) {
    const refusal = Option.getOrNull(Option.map(decodeRefusal(stop.text), ({ error }) => error));
    if (refusal === null || !isNothingToStop(refusal)) {
      return yield* new ContextAgentGoalNotStopped({ status: stop.status, refusal });
    }
  }
  yield* post(EngineSessionCommand.cases.Archive.make({ archived: true }));
});

/** Names the engine's conversation after the thread. */
export const postContextAgentSessionTitle = Effect.fn("contextAgent.postSessionTitle")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  title: string,
) {
  yield* Effect.scoped(
    sessionCommandRequest(
      appUrl,
      sessionId,
      EngineSessionCommand.cases.Rename.make({ title }),
    ).pipe(
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
    ),
  ).pipe(Effect.timeout(REQUEST_TIMEOUT));
});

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
