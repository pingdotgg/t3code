import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
} from "@t3tools/contracts";
import * as Result from "effect/Result";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import { FetchHttpClient, HttpClientError, type HttpMethod } from "effect/http";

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
) =>
  input.prepared.httpAuthorization?._tag === "Dpop"
    ? executeEnvironmentRequest(input).pipe(
        Effect.withSpan(ENVIRONMENT_REQUEST_SPAN, { root: true }),
        withRelayClientTracing,
      )
    : executeEnvironmentRequest(input).pipe(Effect.withSpan(ENVIRONMENT_REQUEST_SPAN));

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
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) {
    return yield* new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(msg("The environment is not connected.")),
      cause: supervisor.target._tag,
    });
  }
  return yield* executeAuthenticatedEnvironmentHttpRequest({
    ...input,
    prepared: prepared.value,
    signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
    remoteAuthorization: yield* Effect.serviceOption(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
    ),
  });
});

/** The connection's credential now: a DPoP token is renewed when it is near expiry or was refused. */
const currentEnvironmentAuthorization = Effect.fnUntraced(function* (
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  remote:
    | Option.Option<RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]>
    | undefined,
  rejectedAccessToken: string | undefined,
): Effect.fn.Return<
  { readonly httpBaseUrl: string; readonly authorization: PreparedHttpAuthorization | null },
  RemoteEnvironmentAuthFetchError
> {
  const authorization = prepared.httpAuthorization;
  if (authorization?._tag !== "Dpop") {
    return { httpBaseUrl: prepared.httpBaseUrl, authorization };
  }
  if (remote === undefined || Option.isNone(remote)) {
    return yield* new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(
        msg("No relay authorization service is available for the environment request."),
      ),
      cause: prepared.target._tag,
    });
  }
  const authFetchError = (cause: unknown) =>
    new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(msg("Could not authorize the environment request.")),
      cause,
    });
  const direct = authorization.directConnection;
  if (direct !== undefined) {
    return {
      httpBaseUrl: prepared.httpBaseUrl,
      authorization: yield* remote.value
        .authorizeDirectDpopHttp(direct, rejectedAccessToken)
        .pipe(Effect.mapError(authFetchError)),
    };
  }
  const current = yield* remote.value
    .authorizeDpopHttp({
      expectedEnvironmentId: prepared.environmentId,
      ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
    })
    .pipe(Effect.mapError(authFetchError));
  return {
    // A learned direct route keeps its own origin; only the token renews.
    httpBaseUrl:
      prepared.target._tag === "RelayConnectionTarget" ? current.httpBaseUrl : prepared.httpBaseUrl,
    authorization: current.httpAuthorization,
  };
});

export interface AuthorizedEnvironmentHttpUrl {
  readonly url: string;
  readonly headers: EnvironmentHttpAuthHeaders;
  /** True for a cookie session, which the request must send with `credentials: "include"`. */
  readonly sendsCookies: boolean;
  /** The DPoP token the headers carry. Pass it back as `rejectedAccessToken` after a 401. */
  readonly accessToken?: string;
}

/**
 * The URL and credentials for one request the caller sends itself on the supervised environment,
 * such as a `fetch` whose body it streams. DPoP headers are signed for this method and URL only.
 */
export const authorizeConnectedEnvironmentHttpUrl = Effect.fn(
  "clientRuntime.state.authorizeConnectedEnvironmentHttpUrl",
)(function* (input: {
  readonly method: HttpMethod.HttpMethod;
  /** Path and optional query, such as `/api/things?id=1`. */
  readonly path: string;
  readonly rejectedAccessToken?: string;
}): Effect.fn.Return<
  AuthorizedEnvironmentHttpUrl,
  RemoteEnvironmentAuthFetchError,
  EnvironmentSupervisor.EnvironmentSupervisor
> {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const prepared = yield* SubscriptionRef.get(supervisor.prepared);
  if (Option.isNone(prepared)) {
    return yield* new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(msg("The environment is not connected.")),
      cause: supervisor.target._tag,
    });
  }
  const { httpBaseUrl, authorization } = yield* currentEnvironmentAuthorization(
    prepared.value,
    yield* Effect.serviceOption(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization),
    input.rejectedAccessToken,
  );
  const url = new URL(input.path, httpBaseUrl).toString();
  const headers = yield* buildEnvironmentAuthHeaders(
    authorization,
    input.method,
    url,
    yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
  );
  return {
    url,
    headers,
    sendsCookies: authorization === null,
    ...(authorization?._tag === "Dpop" ? { accessToken: authorization.accessToken } : {}),
  };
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
  const requestUrlFor = (baseUrl: string) =>
    input.url(makeEnvironmentHttpApiUrlBuilder(baseUrl)[input.group]);
  return yield* Effect.gen(function* () {
    let rejectedAccessToken: string | undefined;
    for (;;) {
      const current = yield* currentEnvironmentAuthorization(
        input.prepared,
        input.remoteAuthorization,
        rejectedAccessToken,
      );
      httpBaseUrl = current.httpBaseUrl;
      const authorization = current.authorization;

      const requestUrl = requestUrlFor(httpBaseUrl);
      const client = yield* makeEnvironmentHttpApiGroupClient(httpBaseUrl, input.group);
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
          input.request({ client, headers }),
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
