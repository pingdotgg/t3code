import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  EnvironmentHttpCommonError,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  HttpMethod,
} from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection, PreparedHttpAuthorization } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  makeEnvironmentHttpApiUrlBuilder,
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";

export interface EnvironmentHttpAuthHeaders {
  readonly authorization?: string;
  readonly dpop?: string;
}

export function withOrchestrationProtocolHeader(
  headers: EnvironmentHttpAuthHeaders,
): EnvironmentHttpAuthHeaders & {
  readonly [ORCHESTRATION_PROTOCOL_HEADER]: typeof ORCHESTRATION_PROTOCOL_VERSION_TEXT;
} {
  return {
    ...headers,
    [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  };
}

/**
 * Cookie-authenticated environments need credentialed mode for cross-origin fetches; bearer/DPoP uses headers.
 * `FetchHttpClient` reads `RequestInit` from the fiber context per request.
 */
const withEnvironmentRequestInit = <A, E, R>(
  authorization: PreparedHttpAuthorization | null,
  requestInit: RequestInit | undefined,
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  if (authorization !== null && requestInit === undefined) return request;
  return request.pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {
      ...requestInit,
      ...(authorization === null ? { credentials: "include" as const } : {}),
    }),
  );
};

const buildEnvironmentAuthHeaders = Effect.fn("environmentHttpAuth.buildEnvironmentAuthHeaders")(
  function* (
    authorization: PreparedHttpAuthorization | null,
    method: HttpMethod.HttpMethod,
    url: string,
    signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>,
  ): Effect.fn.Return<EnvironmentHttpAuthHeaders, RemoteEnvironmentAuthFetchError> {
    if (authorization === null) {
      return {};
    }
    if (authorization._tag === "Bearer") {
      return { authorization: `Bearer ${authorization.token}` };
    }
    if (Option.isNone(signer)) {
      return yield* new RemoteEnvironmentAuthFetchError({
        ...translatableMessage(
          msg("No DPoP signer is available to authorize the environment request."),
        ),
        cause: authorization._tag,
      });
    }
    const proof = yield* signer.value
      .createProof({ method, url, accessToken: authorization.accessToken })
      .pipe(
        Effect.mapError(
          (cause) =>
            new RemoteEnvironmentAuthFetchError({
              ...translatableMessage(
                msg("Could not create the environment request authorization proof."),
              ),
              cause,
            }),
        ),
      );
    return { authorization: `DPoP ${authorization.accessToken}`, dpop: proof };
  },
);

/**
 * A DPoP request is T3 Connect work, so its span starts an exported trace that
 * the environment continues; its local caller's span would leave that trace
 * without a root.
 */
export const executeAuthenticatedEnvironmentHttpRequest = <
  Group extends Parameters<typeof makeEnvironmentHttpApiGroupClient>[1],
  A,
  E,
  R,
>(
  input: Parameters<typeof executeEnvironmentRequest<Group, A, E, R>>[0],
) => traceEnvironmentRequest(input.prepared, executeEnvironmentRequest(input));

const traceEnvironmentRequest = <A, E, R>(
  { httpAuthorization }: Pick<PreparedConnection, "httpAuthorization">,
  effect: Effect.Effect<A, E, R>,
) =>
  httpAuthorization?._tag === "Dpop"
    ? effect.pipe(Effect.withSpan(ENVIRONMENT_REQUEST_SPAN, { root: true }), withRelayClientTracing)
    : effect.pipe(Effect.withSpan(ENVIRONMENT_REQUEST_SPAN));

const HTTP_ORIGIN_REPORT_TIMEOUT_MS = 5_000;

function isHttpOriginTransportFailure(error: RemoteEnvironmentRequestError): boolean {
  return (
    error._tag === "RemoteEnvironmentAuthTimeoutError" ||
    (error._tag === "RemoteEnvironmentAuthFetchError" &&
      HttpClientError.isHttpClientError(error.cause) &&
      error.cause.reason._tag === "TransportError")
  );
}

/** Sends the request with this client's own credentials on the supervised environment. */
export const executeConnectedEnvironmentHttpRequest = Effect.fn(
  "clientRuntime.state.executeConnectedEnvironmentHttpRequest",
)(function* <Group extends Parameters<typeof makeEnvironmentHttpApiGroupClient>[1], A, E, R>(
  input: Omit<
    Parameters<typeof executeEnvironmentRequest<Group, A, E, R>>[0],
    "prepared" | "signer" | "remoteAuthorization"
  >,
) {
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    ...(yield* connectedAuthorization),
  });
});

const connectedAuthorization = Effect.gen(function* () {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) {
    return yield* new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(msg("The environment is not connected.")),
      cause: supervisor.target._tag,
    });
  }
  return {
    prepared: prepared.value,
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
  };
});

const decodeEnvironmentHttpCommonError = Schema.decodeUnknownEffect(EnvironmentHttpCommonError);

export const executeConnectedEnvironmentRawHttpRequest = Effect.fn(
  "clientRuntime.state.executeConnectedEnvironmentRawHttpRequest",
)(function* <A, E, R>(
  request: HttpClientRequest.HttpClientRequest,
  timeoutMs: number,
  read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E, R>,
  options?: { readonly passThroughStatus?: boolean },
) {
  const authorization = yield* connectedAuthorization;
  const method = request.method as HttpMethod.HttpMethod;
  return yield* traceEnvironmentRequest(
    authorization.prepared,
    executeAuthorizedRequest<
      A,
      E | HttpClientError.HttpClientError | EnvironmentHttpCommonError,
      R | HttpClient.HttpClient
    >({
      ...authorization,
      method,
      timeoutMs,
      requestInit: { redirect: "error" },
      url: (baseUrl) => new URL(baseUrl).origin + request.url,
      request: (url, headers) =>
        HttpClient.execute(
          request.pipe(HttpClientRequest.setUrl(url), HttpClientRequest.setHeaders({ ...headers })),
        ).pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* (response) {
              if (response.status >= 200 && response.status < 300) return yield* read(response);
              const error = yield* response.json.pipe(
                Effect.flatMap(decodeEnvironmentHttpCommonError),
                Effect.option,
              );
              if (Option.isSome(error)) return yield* error.value;
              if (options?.passThroughStatus) return yield* read(response);
              return yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap(read));
            }),
          ),
        ),
    }),
  );
});

const ENVIRONMENT_REQUEST_SPAN = "clientRuntime.state.executeAuthenticatedEnvironmentHttpRequest";

const executeEnvironmentRequest = Effect.fnUntraced(function* <
  Group extends Parameters<typeof makeEnvironmentHttpApiGroupClient>[1],
  A,
  E,
  R,
>(input: {
  readonly prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly method: HttpMethod.HttpMethod;
  /**
   * The URL to sign, from the group's contract URL builder. It encodes path
   * params exactly like the request client, so the DPoP proof matches the
   * URL actually sent.
   */
  readonly url: (urls: ReturnType<typeof makeEnvironmentHttpApiUrlBuilder>[Group]) => string;
  readonly timeoutMs: number;
  /** Extra fetch options, such as refusing redirects for credentialed audio uploads. */
  readonly requestInit?: RequestInit;
  readonly group: Group;
  readonly request: (input: {
    readonly client: Effect.Success<ReturnType<typeof makeEnvironmentHttpApiGroupClient<Group>>>;
    readonly headers: EnvironmentHttpAuthHeaders;
  }) => Effect.Effect<A, E, R>;
  /** Some endpoints report rejected credentials in a successful response. */
  readonly isUnauthorizedResponse?: (response: NoInfer<A>) => boolean;
}): Effect.fn.Return<
  A,
  RemoteEnvironmentRequestError,
  Effect.Services<ReturnType<typeof makeEnvironmentHttpApiGroupClient<Group>>> | R
> {
  return yield* executeAuthorizedRequest<
    A,
    E,
    Effect.Services<ReturnType<typeof makeEnvironmentHttpApiGroupClient<Group>>> | R
  >({
    ...input,
    url: (baseUrl) => input.url(makeEnvironmentHttpApiUrlBuilder(baseUrl)[input.group]),
    request: (url, headers) =>
      makeEnvironmentHttpApiGroupClient(new URL(url).origin, input.group).pipe(
        Effect.flatMap((client) => input.request({ client, headers })),
      ),
  });
});

const executeAuthorizedRequest = Effect.fnUntraced(function* <A, E, R>(input: {
  readonly prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]
  >;
  readonly method: HttpMethod.HttpMethod;
  readonly url: (baseUrl: string) => string;
  readonly timeoutMs: number;
  readonly requestInit?: RequestInit;
  readonly request: (url: string, headers: EnvironmentHttpAuthHeaders) => Effect.Effect<A, E, R>;
  readonly isUnauthorizedResponse?: (response: NoInfer<A>) => boolean;
}): Effect.fn.Return<A, RemoteEnvironmentRequestError, R> {
  const supervisor = yield* Effect.serviceOption(EnvironmentSupervisor.EnvironmentSupervisor);
  const registry = yield* Effect.serviceOption(EnvironmentRegistry.EnvironmentRegistry);
  const reportHttpOriginTransportFailure = (failedOrigin: string) => {
    const checkForSupervisor = (
      candidate: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
    ) =>
      candidate.target.environmentId === input.prepared.environmentId &&
      candidate.checkHttpOrigin !== undefined
        ? SubscriptionRef.get(candidate.prepared).pipe(
            Effect.flatMap((current) =>
              Option.isSome(current) && current.value.httpBaseUrl === failedOrigin
                ? candidate.checkHttpOrigin!
                : Effect.void,
            ),
          )
        : Effect.void;
    if (
      Option.isSome(supervisor) &&
      supervisor.value.target.environmentId === input.prepared.environmentId
    ) {
      return checkForSupervisor(supervisor.value);
    }
    if (Option.isSome(registry) && typeof registry.value.run === "function") {
      return Effect.forkDetach(
        registry.value
          .run(
            input.prepared.environmentId,
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(Effect.flatMap(checkForSupervisor)),
          )
          .pipe(Effect.timeoutOption(HTTP_ORIGIN_REPORT_TIMEOUT_MS), Effect.ignore),
        { startImmediately: true },
      ).pipe(Effect.asVoid);
    }
    return Effect.void;
  };

  let httpBaseUrl = input.prepared.httpBaseUrl;
  let requestInFlight = false;
  const requestUrlFor = input.url;
  return yield* Effect.gen(function* () {
    let rejectedAccessToken: string | undefined;
    for (;;) {
      let authorization = input.prepared.httpAuthorization;
      if (authorization?._tag === "Dpop") {
        const remote = input.remoteAuthorization;
        if (remote === undefined || Option.isNone(remote)) {
          return yield* new RemoteEnvironmentAuthFetchError({
            ...translatableMessage(
              msg("No relay authorization service is available for the environment request."),
            ),
            cause: input.prepared.target._tag,
          });
        }
        const authFetchError = (cause: unknown) =>
          new RemoteEnvironmentAuthFetchError({
            ...translatableMessage(msg("Could not authorize the environment request.")),
            cause,
          });
        const direct = authorization.directConnection;
        if (direct !== undefined) {
          authorization = yield* remote.value
            .authorizeDirectDpopHttp(direct, rejectedAccessToken)
            .pipe(Effect.mapError(authFetchError));
        } else {
          const current = yield* remote.value
            .authorizeDpopHttp({
              expectedEnvironmentId: input.prepared.environmentId,
              ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
            })
            .pipe(Effect.mapError(authFetchError));
          // A learned direct route keeps its own origin; only the token renews.
          if (input.prepared.target._tag === "RelayConnectionTarget") {
            httpBaseUrl = current.httpBaseUrl;
          }
          authorization = current.httpAuthorization;
        }
      }

      const requestUrl = requestUrlFor(httpBaseUrl);
      const headers = yield* buildEnvironmentAuthHeaders(
        authorization,
        input.method,
        requestUrl,
        input.signer,
      );
      requestInFlight = true;
      const result = yield* executeEnvironmentHttpRequest(
        requestUrl,
        input.timeoutMs,
        withEnvironmentRequestInit(
          authorization,
          input.requestInit,
          input.request(requestUrl, headers),
        ),
      ).pipe(Effect.result);
      requestInFlight = false;

      if (Result.isFailure(result)) {
        if (
          authorization?._tag === "Dpop" &&
          rejectedAccessToken === undefined &&
          result.failure._tag === "EnvironmentAuthInvalidError" &&
          result.failure.reason === "invalid_credential"
        ) {
          rejectedAccessToken = authorization.accessToken;
          continue;
        }
        if (isHttpOriginTransportFailure(result.failure)) {
          yield* reportHttpOriginTransportFailure(httpBaseUrl);
        }
        return yield* result.failure;
      }

      if (
        authorization?._tag === "Dpop" &&
        input.isUnauthorizedResponse?.(result.success) === true
      ) {
        if (rejectedAccessToken === undefined) {
          rejectedAccessToken = authorization.accessToken;
          continue;
        }
        return yield* new RemoteEnvironmentAuthFetchError({
          ...translatableMessage(
            msg("The environment rejected the renewed session authorization."),
          ),
          cause: result.success,
        });
      }
      return result.success;
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: input.timeoutMs,
      orElse: () =>
        (requestInFlight ? reportHttpOriginTransportFailure(httpBaseUrl) : Effect.void).pipe(
          Effect.andThen(
            Effect.fail(
              new RemoteEnvironmentAuthTimeoutError({
                requestUrl: requestUrlFor(httpBaseUrl),
                timeoutMs: input.timeoutMs,
              }),
            ),
          ),
        ),
    }),
  );
});
