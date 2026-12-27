/**
 * The CabriCode cloud's issue API, signed with an API key saved in Settings or with the credential
 * this machine was linked with. The cloud writes its refusals for people, so they pass through.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  CabriCodeAuthError,
  CabriCodeCloudApi,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeIssueKey,
  CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { CABRICODE_KIND } from "../shared/issueUrl.ts";

const REQUEST_TIMEOUT = "30 seconds";
const REJECTED = "CabriCode Cloud rejected this credential.";

/** A typed client of the cloud at `url`, acting as whoever `token` belongs to. */
export const makeCloudClient = (connection: { readonly url: string; readonly token: string }) =>
  HttpApiClient.make(CabriCodeCloudApi, {
    baseUrl: connection.url,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(connection.token)),
  });
export type CloudClient = Effect.Success<ReturnType<typeof makeCloudClient>>;

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: CABRICODE_KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/** `cloud.example.com` or any page of it, as its origin. Https only: the token rides on every request. */
export function serverOrigin(server: string): string | null {
  const trimmed = server.trim();
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  return url?.protocol === "https:" ? url.origin : null;
}

const decodeScopeKey = Schema.decodeUnknownOption(CabriCodeIssueScopeKey);
const decodeIssueKey = Schema.decodeUnknownOption(CabriCodeIssueKey);

export const scopeParams = (operation: string, scope: string) =>
  Option.match(decodeScopeKey(scope.trim().toUpperCase()), {
    onNone: () => Effect.fail(fail(operation, "not-found", `CabriCode has no scope ${scope}.`)),
    onSome: (scopeKey) => Effect.succeed({ scopeKey }),
  });

export const issueParams = Effect.fnUntraced(function* (
  operation: string,
  input: { readonly scope: string; readonly key: string },
) {
  const { scopeKey } = yield* scopeParams(operation, input.scope);
  const issueKey = yield* Effect.fromOption(decodeIssueKey(input.key.trim().toUpperCase()), () =>
    fail(operation, "not-found", `${input.key} was not found.`),
  );
  return { scopeKey, issueKey };
});

const isRefusal = Schema.is(
  Schema.Union([
    CabriCodeAuthError,
    CabriCodeForbiddenError,
    CabriCodeNotFoundError,
    CabriCodeConflictError,
    CabriCodeValidationError,
  ]),
);

const toTrackerError = (operation: string, cause: unknown, now: number): IssueTrackerError => {
  if (isRefusal(cause)) {
    const reason =
      cause._tag === "CabriCodeAuthError"
        ? "unauthenticated"
        : cause._tag === "CabriCodeNotFoundError"
          ? "not-found"
          : "failed";
    const detail = reason === "unauthenticated" ? REJECTED : cause.detail;
    return fail(operation, reason, detail, { cause });
  }
  const response = HttpClientError.isHttpClientError(cause) ? cause.response : undefined;
  if (response === undefined) {
    const detail = Schema.isSchemaError(cause)
      ? "CabriCode Cloud cannot use that value."
      : "CabriCode Cloud could not be reached.";
    return fail(operation, "failed", detail, { cause });
  }
  // A proxy in front of the cloud answers without the cloud's own error body.
  if (response.status === 401) {
    return fail(operation, "unauthenticated", REJECTED, { cause });
  }
  if (response.status === 429) {
    const seconds = Number(response.headers["retry-after"] ?? Number.NaN);
    return fail(operation, "rate-limited", "CabriCode Cloud's rate limit was reached.", {
      retryAt: Number.isFinite(seconds) ? now + seconds * 1_000 : undefined,
      cause,
    });
  }
  const detail =
    response.status >= 200 && response.status < 300
      ? "CabriCode Cloud returned an unexpected body."
      : `CabriCode Cloud returned HTTP ${response.status}.`;
  return fail(operation, "failed", detail, { cause });
};

export class CabriCodeApi extends Context.Service<
  CabriCodeApi,
  {
    /** Takes the credential so it can vet a new one before it is stored. */
    readonly call: <A, E>(
      operation: string,
      use: (client: CloudClient) => Effect.Effect<A, E>,
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<A, IssueTrackerError>;
  }
>()("@cabricode/issue-tracker-cabricode/server/CabriCodeApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;

  return CabriCodeApi.of({
    call: Effect.fn("CabriCodeApi.call")(function* (operation, use, given) {
      yield* Effect.annotateCurrentSpan({ "cabricode.operation": operation });
      const credential =
        given ??
        (yield* host.credentials
          .get(CABRICODE_KIND)
          .pipe(
            Effect.flatMap(
              Effect.fromOption(() =>
                fail(operation, "unauthenticated", "CabriCode is not connected on this server."),
              ),
            ),
          ));
      const url = serverOrigin(credential.fields["server"] ?? "");
      if (url === null) {
        return yield* fail(
          operation,
          "unauthenticated",
          "Enter the server's address as https://cloud.example.com.",
        );
      }
      const client = yield* makeCloudClient({ url, token: credential.token }).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      const now = yield* Clock.currentTimeMillis;
      return yield* use(client).pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError((error) =>
          Cause.isTimeoutError(error)
            ? fail(operation, "failed", "CabriCode Cloud could not be reached.", { cause: error })
            : toTrackerError(operation, error, now),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(CabriCodeApi, make);
