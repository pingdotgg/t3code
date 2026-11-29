import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  GraphQLClient,
  GraphQLClientError,
  GraphQLMiddleware,
  GraphQLProtocol,
} from "effect/graphql";
import { HttpClient } from "effect/http";
import * as Headers from "effect/http/Headers";
import { ExpoApiGraphQLGroup, type T3EasSimulatorSession } from "./ExpoApi.graphql.ts";
import {
  ExpoApiError,
  type ExpoCredential,
  type EasSession,
  type EasApp,
  type CreateEasSessionInput,
} from "./ExpoApi.ts";

const EXPO_GRAPHQL_URL = "https://api.expo.dev/graphql";
const REQUEST_TIMEOUT = "30 seconds";

/** Sends every operation with the resolved credential. */
class ExpoAuth extends GraphQLMiddleware.Service<ExpoAuth>()("t3/server/device/ExpoApi/ExpoAuth") {}

const ExpoGroup = ExpoApiGraphQLGroup.middleware(ExpoAuth);

/**
 * Expo's answer as an `ExpoApiError`, which has no cause: a transport error's
 * holds the request with its credential header, and a decode error's can
 * quote session tokens. These errors also travel to clients as RPC defects.
 */
const toExpoApiError = (
  operation: string,
  credential: ExpoCredential,
  error: GraphQLClientError.GraphQLClientError,
): ExpoApiError => {
  const reason = error.reason;
  const status =
    reason._tag === "TransportError" || reason._tag === "ResponseError" ? reason.status : undefined;
  // Expo user errors have `errorType: "USER"`, no `isTransient`, and null data (eas-cli's rule).
  // Apollo's `code` is unreliable: Expo also uses INTERNAL_SERVER_ERROR for user errors.
  // GraphQL errors at 5xx, beside data, or caused by Expo may follow a request that ran.
  const errors = reason._tag === "ResponseError" ? reason.errors : [];
  const fault = errors.some(
    ({ extensions }) =>
      extensions?.isTransient === true ||
      (extensions?.errorType !== undefined && extensions.errorType !== "USER") ||
      extensions?.errorCode === "INTERNAL_SERVER_ERROR",
  );
  const usersFault =
    errors.length > 0 && errors.every(({ extensions }) => extensions?.errorType === "USER");
  const uncertain =
    reason._tag === "ResponseError" &&
    (fault || (reason.data !== undefined && !(reason.data === null && usersFault)));
  const rejected =
    reason._tag === "EncodeError" ||
    (status !== undefined &&
      status < 500 &&
      !uncertain &&
      (status >= 400 || reason._tag === "ResponseError"));
  // Expo's own messages are the reason the user acts on, but nothing promises
  // they never echo a request: the credential is cut out, and they are bounded.
  const secret = Redacted.value(credential.header.value);
  const token = secret.replace(/^Bearer /, "");
  const scrub = (text: string) =>
    text.replaceAll(secret, "[redacted]").replaceAll(token, "[redacted]").slice(0, 300);
  const failure = (detail: string) =>
    new ExpoApiError({
      operation,
      detail: scrub(detail),
      rejected,
      ...(status !== undefined ? { status } : {}),
    });
  if (status === 401 || status === 403) {
    const what = credential.source === "eas-login" ? "eas login session" : "access token";
    return failure(`the ${what} was rejected (HTTP ${status})`);
  }
  switch (reason._tag) {
    case "ResponseError":
      return failure(reason.errors.map((graphQlError) => graphQlError.message).join("; "));
    case "TransportError":
      return failure(
        status === undefined ? "Expo's API is unreachable" : `unexpected response (HTTP ${status})`,
      );
    case "EncodeError":
      return failure("the request could not be encoded");
    default:
      return failure("unexpected response");
  }
};

const toSession = (
  session: T3EasSimulatorSession.Result["deviceRunSessions"]["byId"],
): EasSession => {
  const remote = session.remoteConfig;
  return {
    id: session.id,
    status: session.status,
    endpoints:
      remote?.__typename === "AgentDeviceRunSessionRemoteConfig"
        ? {
            agentDevice: {
              url: remote.agentDeviceRemoteSessionUrl,
              token: Redacted.make(remote.agentDeviceRemoteSessionToken),
            },
            preview:
              remote.previewApiUrl && remote.webPreviewToken
                ? { url: remote.previewApiUrl, token: Redacted.make(remote.webPreviewToken) }
                : null,
          }
        : null,
  };
};

/** Typed calls against Expo's API with one resolved credential. */
export const makeExpoApi = (http: HttpClient.HttpClient, credential: ExpoCredential) => {
  const client = GraphQLClient.make(ExpoGroup).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          ExpoAuth,
          GraphQLMiddleware.mapRequest((request) =>
            Effect.succeed({
              ...request,
              headers: Headers.set(
                request.headers,
                credential.header.name,
                Redacted.value(credential.header.value),
              ),
            }),
          ),
        ),
        GraphQLProtocol.layerHttp({ url: EXPO_GRAPHQL_URL }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        ),
      ),
    ),
  );
  const call = <A>(
    operation: string,
    run: (
      client: GraphQLClient.FromGroup<typeof ExpoGroup>,
    ) => Effect.Effect<A, GraphQLClientError.GraphQLClientError>,
  ) =>
    Effect.flatMap(client, run).pipe(
      Effect.mapError((error) => toExpoApiError(operation, credential, error)),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(new ExpoApiError({ operation, detail: "Expo's API did not answer in time" })),
      }),
      Effect.withSpan(`ExpoApi.${operation}`),
    );

  return {
    credential,
    viewer: call("read the signed-in account", (expo) => expo.T3ExpoViewer()).pipe(
      Effect.flatMap(({ meActor }) =>
        meActor === null
          ? Effect.fail(
              new ExpoApiError({
                operation: "read the signed-in account",
                detail: "no account is signed in",
              }),
            )
          : Effect.succeed({
              name:
                "username" in meActor
                  ? meActor.username
                  : "firstName" in meActor
                    ? (meActor.firstName ?? meActor.__typename)
                    : meActor.__typename,
              apps: meActor.accounts.flatMap((account) =>
                account.appsPaginated.edges.map(({ node }): EasApp => node),
              ),
            }),
      ),
    ),
    create: (input: CreateEasSessionInput) =>
      call("start a simulator session", (expo) =>
        expo.T3CreateEasSimulatorSession({
          input: {
            appId: input.appId,
            platform: input.platform === "ios" ? "IOS" : "ANDROID",
            type: "AGENT_DEVICE",
            name: input.name,
            maxRunTimeMinutes: input.maxRunTimeMinutes,
            maxIdleTimeMinutes: input.maxIdleTimeMinutes,
            // Expo only issues the preview host's API URL when preview access is configured.
            corsOrigins: ["http://localhost"],
          },
        }),
      ).pipe(Effect.map(({ deviceRunSession }) => deviceRunSession.createDeviceRunSession.id)),
    session: (id: string) =>
      call("read a simulator session", (expo) => expo.T3EasSimulatorSession({ id })).pipe(
        Effect.map(({ deviceRunSessions }) => toSession(deviceRunSessions.byId)),
      ),
    activeSessions: (appId: string) =>
      call("list simulator sessions", (expo) =>
        expo.T3ActiveEasSimulatorSessions({
          appId,
          filter: { statuses: ["NEW", "QUEUED", "STARTING", "IN_PROGRESS"] },
        }),
      ).pipe(
        Effect.map(({ app }) => app.byId.deviceRunSessionsPaginated.edges.map(({ node }) => node)),
      ),
    stop: (id: string) =>
      call("stop a simulator session", (expo) => expo.T3StopEasSimulatorSession({ id })).pipe(
        Effect.map(({ deviceRunSession }) => deviceRunSession.ensureDeviceRunSessionStopped.status),
      ),
  };
};
