import { MarkedText, markedTextEnglish, translatableMessage } from "../errors/translatable.ts";
import { msg } from "gt-i18n";
import {
  EnvironmentBootstrapHttpApi,
  EnvironmentHttpCommonError,
  type EnvironmentAuthInvalidError,
  type EnvironmentConnectApprovalPendingError,
  type EnvironmentInternalError,
  type EnvironmentOperationForbiddenError,
  type EnvironmentRequestInvalidError,
  type EnvironmentResourceNotFoundError,
  type EnvironmentScopeRequiredError,
} from "@t3tools/contracts/environmentHttpBootstrap";
import type { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);

export class RemoteEnvironmentAuthFetchError extends Schema.TaggedError<RemoteEnvironmentAuthFetchError>()(
  "RemoteEnvironmentAuthFetchError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

class RemoteEnvironmentAuthInvalidJsonError extends Schema.TaggedError<RemoteEnvironmentAuthInvalidJsonError>()(
  "RemoteEnvironmentAuthInvalidJsonError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

export class RemoteEnvironmentAuthUndeclaredStatusError extends Schema.TaggedError<RemoteEnvironmentAuthUndeclaredStatusError>()(
  "RemoteEnvironmentAuthUndeclaredStatusError",
  {
    status: Schema.Number,
    requestUrl: Schema.String,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Remote environment endpoint ${{ url: this.requestUrl }} returned undeclared status ${{ status: String(this.status) }}.`,
    ];
  }
}

export class RemoteEnvironmentAuthTimeoutError extends Schema.TaggedError<RemoteEnvironmentAuthTimeoutError>()(
  "RemoteEnvironmentAuthTimeoutError",
  {
    requestUrl: Schema.String,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`Remote environment endpoint ${{ url: this.requestUrl }} timed out after ${{ timeoutMs: String(this.timeoutMs) }}ms.`,
    ];
  }
}

const isRemoteEnvironmentAuthTimeoutError = Schema.is(RemoteEnvironmentAuthTimeoutError);

export type RemoteEnvironmentRequestError =
  | EnvironmentRequestInvalidError
  | EnvironmentAuthInvalidError
  | EnvironmentScopeRequiredError
  | EnvironmentOperationForbiddenError
  | EnvironmentResourceNotFoundError
  | EnvironmentInternalError
  | EnvironmentConnectApprovalPendingError
  | RemoteEnvironmentAuthFetchError
  | RemoteEnvironmentAuthInvalidJsonError
  | RemoteEnvironmentAuthUndeclaredStatusError
  | RemoteEnvironmentAuthTimeoutError;

export const layerRemoteHttpClient = (
  fetchFn: typeof globalThis.fetch,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.merge(
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn))),
    HttpObservability.layer,
  );

const remoteApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

let fullEnvironmentHttpApi: Promise<typeof EnvironmentHttpApi> | undefined;

// The full API compiles schemas for every route; startup only needs metadata and auth.
const loadFullEnvironmentHttpApi = () =>
  (fullEnvironmentHttpApi ??= import("@t3tools/contracts/environmentHttp").then(
    (contracts) => contracts.EnvironmentHttpApi,
    (error: unknown) => {
      fullEnvironmentHttpApi = undefined;
      throw error;
    },
  ));

export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  Effect.promise(loadFullEnvironmentHttpApi).pipe(
    Effect.flatMap((api) => HttpApiClient.make(api, { baseUrl: remoteApiBaseUrl(httpBaseUrl) })),
  );

type EnvironmentHttpApiGroup = keyof typeof EnvironmentHttpApi.groups;
type EnvironmentHttpApiGroupClient<Group extends EnvironmentHttpApiGroup> = HttpApiClient.ForApi<
  typeof EnvironmentHttpApi
>[Group];
export type EnvironmentHttpApiUrlBuilder = HttpApiClient.UrlBuilder<typeof EnvironmentHttpApi>;

const isBootstrapGroup = (
  group: EnvironmentHttpApiGroup,
): group is keyof typeof EnvironmentBootstrapHttpApi.groups =>
  group === "metadata" || group === "auth";

type EnvironmentApi = typeof EnvironmentBootstrapHttpApi | typeof EnvironmentHttpApi;

const apiForGroup = (group: EnvironmentHttpApiGroup): Effect.Effect<EnvironmentApi> =>
  isBootstrapGroup(group)
    ? Effect.succeed(EnvironmentBootstrapHttpApi)
    : Effect.promise(loadFullEnvironmentHttpApi);

type EndpointMethod = (request: never) => unknown;

// `HttpApiClient.endpoint` is typed per literal group and endpoint, but a lazy client only learns
// endpoint names at runtime. `makeEnvironmentHttpApiGroupClient` restores the group's types.
const compileEndpoint = HttpApiClient.endpoint as unknown as (
  api: EnvironmentApi,
  options: {
    readonly httpClient: HttpClient.HttpClient;
    readonly group: string;
    readonly endpoint: string;
    readonly baseUrl: string;
  },
) => Effect.Effect<EndpointMethod>;

// Compiling an endpoint builds its codecs, which on a phone costs more than the request, so each
// compiles on its first call. Compiling is synchronous, so concurrent first calls share one. The
// API registers no client middleware, so the context a compiled endpoint captures is never read.
const makeLazyGroupClient = (
  api: EnvironmentApi,
  httpClient: HttpClient.HttpClient,
  group: EnvironmentHttpApiGroup,
  baseUrl: string,
): Record<string, EndpointMethod> => {
  const groups: Readonly<Record<string, { readonly endpoints: object }>> = api.groups;
  const client: Record<string, EndpointMethod> = {};
  for (const endpoint of Object.keys(groups[group]?.endpoints ?? {})) {
    let method: EndpointMethod | undefined;
    client[endpoint] = (request) => {
      method ??= Effect.runSync(compileEndpoint(api, { httpClient, group, endpoint, baseUrl }));
      return method(request);
    };
  }
  return client;
};

// Group clients are reused per HTTP client and origin, and with them their compiled endpoints.
const groupClients = new WeakMap<HttpClient.HttpClient, Map<string, unknown>>();

export const makeEnvironmentHttpApiGroupClient = <Group extends EnvironmentHttpApiGroup>(
  httpBaseUrl: string,
  group: Group,
): Effect.Effect<EnvironmentHttpApiGroupClient<Group>, never, HttpClient.HttpClient> =>
  Effect.flatMap(HttpClient.HttpClient, (httpClient) => {
    const baseUrl = remoteApiBaseUrl(httpBaseUrl);
    const key = `${group} ${baseUrl}`;
    let clients = groupClients.get(httpClient);
    if (clients === undefined) {
      clients = new Map();
      groupClients.set(httpClient, clients);
    }
    // Each method is the endpoint of the same name in this group of the environment API.
    const asGroupClient = (client: unknown) => client as EnvironmentHttpApiGroupClient<Group>;
    const cached = clients.get(key);
    if (cached !== undefined) return Effect.succeed(asGroupClient(cached));
    return apiForGroup(group).pipe(
      Effect.map((api) => {
        const client = makeLazyGroupClient(api, httpClient, group, baseUrl);
        clients.set(key, client);
        return asGroupClient(client);
      }),
    );
  });

const bootstrapUrlBuilders = new Map<
  string,
  HttpApiClient.UrlBuilder<typeof EnvironmentBootstrapHttpApi>
>();
const urlBuilders = new Map<string, EnvironmentHttpApiUrlBuilder>();

const cachedUrlBuilder = <Builder>(
  builders: Map<string, Builder>,
  baseUrl: string,
  build: () => Builder,
): Builder => {
  let builder = builders.get(baseUrl);
  if (builder === undefined) {
    builder = build();
    builders.set(baseUrl, builder);
  }
  return builder;
};

/** URLs encoded exactly like the group's requests, for signing them. Reused per origin. */
export const makeEnvironmentHttpApiGroupUrlBuilder = <Group extends EnvironmentHttpApiGroup>(
  httpBaseUrl: string,
  group: Group,
): Effect.Effect<EnvironmentHttpApiUrlBuilder[Group]> => {
  const baseUrl = remoteApiBaseUrl(httpBaseUrl);
  if (isBootstrapGroup(group)) {
    const builder = cachedUrlBuilder(bootstrapUrlBuilders, baseUrl, () =>
      HttpApiClient.urlBuilder(EnvironmentBootstrapHttpApi, { baseUrl }),
    );
    return Effect.succeed(builder[group] as EnvironmentHttpApiUrlBuilder[Group]);
  }
  return Effect.promise(loadFullEnvironmentHttpApi).pipe(
    Effect.map(
      (api) =>
        cachedUrlBuilder(urlBuilders, baseUrl, () => HttpApiClient.urlBuilder(api, { baseUrl }))[
          group
        ],
    ),
  );
};

const failRemoteRequest = (
  requestUrl: string,
  cause: unknown,
): Effect.Effect<never, RemoteEnvironmentRequestError> => {
  if (isRemoteEnvironmentAuthTimeoutError(cause)) {
    return Effect.fail(cause);
  }
  if (isEnvironmentHttpCommonError(cause)) {
    return Effect.fail(cause);
  }
  if (Schema.isSchemaError(cause)) {
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        ...translatableMessage(
          msg`Remote environment endpoint returned an invalid response from ${{ url: requestUrl }}.`,
        ),
        cause,
      }),
    );
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    const response = cause.response;
    if (response.status < 200 || response.status >= 300) {
      return Effect.fail(
        new RemoteEnvironmentAuthUndeclaredStatusError({ requestUrl, status: response.status }),
      );
    }
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        ...translatableMessage(
          msg`Remote environment endpoint returned an invalid response from ${{ url: requestUrl }}.`,
        ),
        cause,
      }),
    );
  }
  return Effect.fail(
    new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(
        msg`Failed to fetch remote environment endpoint ${{ url: requestUrl }} (${{ cause: String(cause) }}).`,
      ),
      cause,
    }),
  );
};

const REMOTE_REQUEST_HEDGE_DELAY = Duration.seconds(2);

/**
 * Starts one identical attempt if an idempotent request has not settled after
 * `REMOTE_REQUEST_HEDGE_DELAY`: Tailscale can black-hole the first connection after a wake.
 * Once both run, the first success wins; it fails only when both attempts fail.
 */
export const hedgeIdempotentRequest = <A, E, R>(
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.scopedWith((scope) =>
    Effect.forkIn(request, scope, { startImmediately: true }).pipe(
      Effect.flatMap((first) =>
        Fiber.join(first).pipe(
          Effect.timeoutOrElse({
            duration: REMOTE_REQUEST_HEDGE_DELAY,
            orElse: () => Effect.race(Fiber.join(first), request),
          }),
        ),
      ),
    ),
  );

export const executeEnvironmentHttpRequest = <A, E, R>(
  requestUrl: string,
  timeoutMs: number,
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, RemoteEnvironmentRequestError, R> =>
  request.pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new RemoteEnvironmentAuthTimeoutError({ requestUrl, timeoutMs })),
        onSome: Effect.succeed,
      }),
    ),
    Effect.catch((cause) => failRemoteRequest(requestUrl, cause)),
  );
