import { MarkedText, markedTextEnglish, translatableMessage } from "../errors/translatable.ts";
import { msg } from "gt-i18n";
import {
  ENVIRONMENT_HTTP_GROUPS,
  EnvironmentHttpApi,
  EnvironmentHttpCommonError,
  type EnvironmentAuthInvalidError,
  type EnvironmentConnectApprovalPendingError,
  type EnvironmentInternalError,
  type EnvironmentOperationForbiddenError,
  type EnvironmentRequestInvalidError,
  type EnvironmentResourceNotFoundError,
  type EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

let cachedIsEnvironmentHttpCommonError:
  | ((input: unknown) => input is EnvironmentHttpCommonError)
  | undefined;
const isEnvironmentHttpCommonError = (input: unknown): input is EnvironmentHttpCommonError =>
  (cachedIsEnvironmentHttpCommonError ??= Schema.is(EnvironmentHttpCommonError))(input);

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

let cachedIsRemoteEnvironmentAuthTimeoutError:
  | ((input: unknown) => input is RemoteEnvironmentAuthTimeoutError)
  | undefined;
const isRemoteEnvironmentAuthTimeoutError = (
  input: unknown,
): input is RemoteEnvironmentAuthTimeoutError =>
  (cachedIsRemoteEnvironmentAuthTimeoutError ??= Schema.is(RemoteEnvironmentAuthTimeoutError))(
    input,
  );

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

export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });

type EnvironmentHttpApiGroup = keyof typeof EnvironmentHttpApi.groups;

// Building every group's schemas costs a phone more than the request that needs one of them.
const apiWithGroup = (group: EnvironmentHttpApiGroup) =>
  HttpApi.make("environment").add(
    ENVIRONMENT_HTTP_GROUPS[group](),
  ) as unknown as typeof EnvironmentHttpApi;

const buildGroupClient = <Group extends EnvironmentHttpApiGroup>(
  httpClient: HttpClient.HttpClient,
  group: Group,
  baseUrl: string,
) => HttpApiClient.group(apiWithGroup(group), { httpClient, group, baseUrl });

// Building either compiles a codec per endpoint, which on a phone costs more than the request.
// Both are reused per origin: the API registers no client middleware, so the context a group
// client captures when built is never read.
const groupClients = new WeakMap<HttpClient.HttpClient, Map<string, unknown>>();
const urlBuilders = new Map<string, HttpApiClient.UrlBuilder<typeof EnvironmentHttpApi>>();

export const makeEnvironmentHttpApiGroupClient = <Group extends EnvironmentHttpApiGroup>(
  httpBaseUrl: string,
  group: Group,
) =>
  Effect.flatMap(HttpClient.HttpClient, (httpClient) => {
    const baseUrl = remoteApiBaseUrl(httpBaseUrl);
    const key = `${group} ${baseUrl}`;
    let clients = groupClients.get(httpClient);
    if (clients === undefined) {
      clients = new Map();
      groupClients.set(httpClient, clients);
    }
    const cached = clients.get(key) as
      | Effect.Success<ReturnType<typeof buildGroupClient<Group>>>
      | undefined;
    if (cached !== undefined) return Effect.succeed(cached);
    return buildGroupClient(httpClient, group, baseUrl).pipe(
      Effect.map((client) => {
        clients.set(key, client);
        return client;
      }),
    );
  });

const makeUrlBuilder = (baseUrl: string) => {
  const builder = {} as HttpApiClient.UrlBuilder<typeof EnvironmentHttpApi>;
  for (const group of Object.keys(ENVIRONMENT_HTTP_GROUPS) as Array<EnvironmentHttpApiGroup>) {
    Object.defineProperty(builder, group, {
      configurable: true,
      enumerable: true,
      get: () => {
        const value = HttpApiClient.urlBuilder(apiWithGroup(group), { baseUrl })[group];
        Object.defineProperty(builder, group, { value, enumerable: true });
        return value;
      },
    });
  }
  return builder;
};

export const makeEnvironmentHttpApiUrlBuilder = (httpBaseUrl: string) => {
  const baseUrl = remoteApiBaseUrl(httpBaseUrl);
  let builder = urlBuilders.get(baseUrl);
  if (builder === undefined) {
    builder = makeUrlBuilder(baseUrl);
    urlBuilders.set(baseUrl, builder);
  }
  return builder;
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
