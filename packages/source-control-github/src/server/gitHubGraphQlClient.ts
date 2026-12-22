import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import { dual } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as Headers from "effect/http/Headers";
import { GraphQLClientError, GraphQLMiddleware, GraphQLProtocol } from "effect/graphql";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  collectUint8StreamChunks,
  decodeUtf8,
} from "@t3tools/provider-core/server/collectStreamText";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";

const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TRANSIENT_QUERY_RETRY_DELAY = Duration.millis(300);
/** Added to the answer, never sent: names the credential an errored answer was given to. */
const CREDENTIAL_SOURCE_HEADER = "x-t3code-credential-source";
const CREDENTIAL_ACCOUNT_HEADER = "x-t3code-credential-account";
const isCredentialSource = Schema.is(GitHubCredentials.GitHubCredentialSource);
const hasQueryCost = Schema.is(
  Schema.Struct({
    rateLimit: Schema.Struct({ cost: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  }),
);

/**
 * The credential a refused answer was given to, as the not-found error records it, and whether
 * every miss is under `repository`: GitHub then read the repository with that credential.
 */
export const refusedCredential = (
  error: GraphQLClientError.GraphQLClientError,
): {
  readonly credential?: GitHubCredentials.GitHubCredentialSource;
  readonly account?: string;
  readonly repositoryVisible?: true;
} => {
  const errors = error.reason._tag === "ResponseError" ? error.reason.errors : [];
  const repositoryVisible =
    errors.length > 0 &&
    errors.every(({ path }) => path !== undefined && path.length > 1 && path[0] === "repository");
  const headers =
    (error.reason._tag === "ResponseError" ? error.reason.headers : undefined) ?? Headers.empty;
  const credential = Option.filter(
    Headers.get(headers, CREDENTIAL_SOURCE_HEADER),
    isCredentialSource,
  );
  const account = Headers.get(headers, CREDENTIAL_ACCOUNT_HEADER);
  return {
    ...(Option.isSome(credential) ? { credential: credential.value } : {}),
    ...(Option.isSome(account) ? { account: account.value } : {}),
    ...(repositoryVisible ? { repositoryVisible } : {}),
  };
};

/** One client serves all hosts; each call must supply its target. */
export class GitHubGraphQlTarget extends Context.Service<
  GitHubGraphQlTarget,
  {
    readonly host: string;
    readonly operation: string;
    readonly onResponseDate?: (time: number) => void;
    /** Overrides `SourceControlRateLimit.Interactive` for this one call. */
    readonly allowReserve?: boolean | undefined;
    /** A longer answer fails as a `GitHubApiResponseError`. Defaults to 8 MB. */
    readonly maxResponseBytes?: number | undefined;
  }
>()("@t3tools/source-control-github/server/gitHubGraphQlClient/GitHubGraphQlTarget") {}

// Group traces by query without exposing query text.
function queryHash(query: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < query.length; index++) {
    hash ^= query.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Whether every error is a NOT_FOUND on a lookup: a root field (with its list items),
 * `repository.issue`, `repository.pullRequest` or `repository.issueOrPullRequest`. A NOT_FOUND
 * deeper down is one field GitHub could not resolve.
 */
export const isNotFoundOnly = (error: unknown): boolean =>
  GraphQLClientError.isGraphQLClientError(error) &&
  error.reason._tag === "ResponseError" &&
  error.reason.errors.every(
    ({ type, path }) =>
      type === "NOT_FOUND" &&
      (path === undefined ||
        path.slice(1).every((segment) => typeof segment === "number") ||
        (path.length === 2 &&
          path[0] === "repository" &&
          (path[1] === "issue" || path[1] === "pullRequest" || path[1] === "issueOrPullRequest"))),
  );

/** GitHub's message for each error in an answer, with the field it names. */
export const describeErrors = (error: GraphQLClientError.GraphQLClientError) =>
  error.reason._tag === "ResponseError"
    ? error.reason.errors.map(({ message, path }) =>
        path === undefined || path.length === 0 ? message : `${message} (at ${path.join(".")})`,
      )
    : [];

/**
 * A query can be replayed safely after a network transport failure (no HTTP status). Answers
 * GitHub actually sent—4xx, auth failures, rate limits and server errors—are left to their
 * existing fallbacks instead of being replayed.
 */
const isTransientQueryTransportError = (error: unknown): boolean => {
  if (!GraphQLClientError.isGraphQLClientError(error)) return false;
  const reason = error.reason;
  if (reason._tag !== "TransportError" || !reason.isRetryable) return false;
  return reason.status === undefined;
};

type Send = Parameters<GraphQLMiddleware.Implementation["execute"]>[0]["next"];

class PendingQuery {
  readonly key: string;
  readonly send: ReturnType<Send>;

  constructor(key: string, send: ReturnType<Send>) {
    this.key = key;
    this.send = send;
  }

  [Equal.symbol](other: unknown): boolean {
    return other instanceof PendingQuery && this.key === other.key;
  }

  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

/** Share REST's credentials/slots/quota/pause; leave non-rate-limit errors to each lookup. */
export class GitHubGraphQlAuth extends GraphQLMiddleware.Service<
  GitHubGraphQlAuth,
  { requires: GitHubGraphQlTarget; error: GitHubRequestPolicy.GitHubApiError }
>()("@t3tools/source-control-github/server/gitHubGraphQlClient/GitHubGraphQlAuth") {
  static readonly layer = Layer.effect(
    GitHubGraphQlAuth,
    Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const pending = yield* Cache.make({
        lookup: (query: PendingQuery) => query.send,
        capacity: Infinity,
        timeToLive: Duration.zero,
      });
      return GitHubGraphQlAuth.of({
        execute: Effect.fn("GitHubGraphQlAuth.execute")(function* ({ request, next }) {
          const target = yield* GitHubGraphQlTarget;
          const host = normalizeHost(target.host);
          // Effect has already rendered all aliases. Add one root field to the generated
          // query so each batch reports its cost once and the result schemas stay unchanged.
          const query =
            request.kind === "query"
              ? request.query.replace(/^query \w+(?:\([^{}]*\))?\{/, "$&rateLimit{cost} ")
              : request.query;
          yield* Effect.annotateCurrentSpan({
            "github.kind": "graphql",
            "github.graphql.operation_name": request.operationName,
            "github.graphql.query_hash": queryHash(query),
          });
          // The policy can retry with a personal credential on the same span.
          let cost = 0;
          const response = yield* policy.request(
            {
              host,
              operation: target.operation,
              resource: "graphql",
              isWrite: request.kind === "mutation",
              allowReserve: target.allowReserve ?? (yield* SourceControlRateLimit.Interactive),
            },
            (headers, held, fingerprint, writeVersion) => {
              const send = () =>
                next({ ...request, query, headers: Headers.setAll(request.headers, headers) });
              const sent =
                request.kind === "query"
                  ? send().pipe(
                      Effect.retry({
                        times: 1,
                        while: isTransientQueryTransportError,
                        schedule: Schedule.spaced(TRANSIENT_QUERY_RETRY_DELAY),
                      }),
                      Effect.tap(({ data }) => {
                        if (!hasQueryCost(data)) return Effect.void;
                        cost += data.rateLimit.cost;
                        return Effect.annotateCurrentSpan("github.graphql.cost", cost);
                      }),
                    )
                  : send();
              const answerEffect =
                request.kind === "query" &&
                Object.keys(request.headers).length === 0 &&
                request.urlParams.params.length === 0
                  ? Effect.flatMap(SourceControlRateLimit.CredentialScope, (scope) =>
                      Cache.get(
                        pending,
                        new PendingQuery(
                          JSON.stringify([
                            host,
                            fingerprint,
                            writeVersion,
                            scope,
                            target.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
                            query,
                            request.operationName,
                            request.variables,
                            request.extensions,
                          ]),
                          sent,
                        ),
                      ),
                    )
                  : sent;
              return answerEffect.pipe(
                Effect.map((answer) => {
                  const status = answer.status;
                  const responseHeaders = answer.headers ?? Headers.empty;
                  const limit = GitHubRequestPolicy.rateLimitTag({
                    status: status ?? 200,
                    headers: responseHeaders,
                    ...(answer.errors === undefined ? {} : { graphqlErrors: answer.errors }),
                  });
                  const errors = answer.errors ?? [];
                  // A missing PR or issue in a repository this credential read is missing for
                  // every credential; asking again would blame whichever one cannot read it.
                  const missingInRepository =
                    errors.length > 0 &&
                    errors.every(
                      ({ type, path }) =>
                        type === "NOT_FOUND" &&
                        path?.length === 2 &&
                        /^(?:_\d+_)?repository$/.test(String(path[0])),
                    );
                  const withheld =
                    !missingInRepository &&
                    errors.some(
                      (error) => error["type"] === "NOT_FOUND" || error["type"] === "FORBIDDEN",
                    );
                  return limit
                    ? { _tag: limit, status, headers: responseHeaders }
                    : {
                        _tag: "Ok" as const,
                        // The origin is local; never trust one GitHub's answer carries.
                        value: {
                          ...answer,
                          headers: Headers.setAll(
                            Headers.remove(
                              Headers.remove(responseHeaders, CREDENTIAL_SOURCE_HEADER),
                              CREDENTIAL_ACCOUNT_HEADER,
                            ),
                            {
                              ...(held.source === undefined
                                ? {}
                                : { [CREDENTIAL_SOURCE_HEADER]: held.source }),
                              ...(held.account === undefined
                                ? {}
                                : { [CREDENTIAL_ACCOUNT_HEADER]: held.account }),
                            },
                          ),
                        },
                        withheld,
                        status,
                        headers: responseHeaders,
                      };
                }),
                Effect.catchIf(GraphQLClientError.isGraphQLClientError, (error) =>
                  refused(error, { host, operation: target.operation }),
                ),
              );
            },
          );
          if (target.onResponseDate) {
            const date = Date.parse(response.headers.date ?? "");
            if (Number.isFinite(date)) target.onResponseDate(date);
          }
          return response;
        }),
        subscribe: () => Stream.die(new Error("GitHub GraphQL has no subscriptions.")),
      });
    }),
  );
}

/**
 * What a refusal GitHub sent as an HTTP status means, read the way REST reads one. A
 * failure that never reached GitHub is a request error; one that is not about the transport
 * (an answer that does not decode) is the client's own.
 */
const refused = Effect.fn("gitHubGraphQlClient.refused")(function* (
  error: GraphQLClientError.GraphQLClientError,
  context: { readonly host: string; readonly operation: string },
) {
  const reason = error.reason;
  if (reason._tag !== "TransportError" && reason._tag !== "ResponseError") {
    return yield* error;
  }
  const status = reason.status;
  if (reason._tag === "TransportError" && status === undefined) {
    return yield* new GitHubRequestPolicy.GitHubApiRequestError({ ...context, cause: error });
  }
  const headers = reason.headers ?? Headers.empty;
  // A secondary limit is a 403 that only its body names, which the transport read.
  const body =
    reason._tag === "TransportError" &&
    HttpClientError.isHttpClientError(reason.cause) &&
    reason.cause.response !== undefined
      ? yield* reason.cause.response.text.pipe(Effect.orElseSucceed(() => ""))
      : "";
  const limit = GitHubRequestPolicy.rateLimitTag({
    status: status ?? 200,
    headers,
    body,
    ...(reason._tag === "ResponseError" ? { graphqlErrors: reason.errors } : {}),
  });
  const tag = limit ?? (status === 401 ? "Unauthorized" : status === 404 ? "NotFound" : "Failed");
  return { _tag: tag, status: status ?? 200, headers } as const;
});

/**
 * Reads each answer whole, up to the call's byte cap, before the protocol parses it. A body cut
 * at the cap hides any `errors` past the cut and cannot be decoded, so it fails, which the
 * middleware reports as a `GitHubApiResponseError` with the answer's status.
 */
const capResponse = Effect.fn("gitHubGraphQlClient.capResponse")(function* (
  effect: Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
) {
  const response = yield* effect;
  const target = yield* Effect.serviceOption(GitHubGraphQlTarget);
  const maxBytes = Option.match(target, {
    onNone: () => DEFAULT_MAX_RESPONSE_BYTES,
    onSome: (target) => target.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
  });
  const collected = yield* collectUint8StreamChunks({ stream: response.stream, maxBytes }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "EmptyBodyError",
      () => Effect.succeed({ chunks: [], bytes: 0, truncated: false }),
    ),
  );
  if (collected.truncated) {
    return yield* new HttpClientError.HttpClientError({
      reason: new HttpClientError.DecodeError({
        request: response.request,
        response,
        description: `The answer is longer than ${maxBytes} bytes.`,
      }),
    });
  }
  const { text } = decodeUtf8(Buffer.concat(collected.chunks, collected.bytes));
  return HttpClientResponse.fromWeb(
    response.request,
    new Response(text === "" ? null : text, { status: response.status, headers: response.headers }),
  );
});

// Endpoint URLs isolate hosts. Disable client tracing to protect SHAs and branches in url.full.
const layerProtocol = GraphQLProtocol.layerHttp({
  url: ({ context }) =>
    GitHubRequestPolicy.gitHubApiUrls(Context.getUnsafe(context, GitHubGraphQlTarget).host).graphql,
}).pipe(
  Layer.provide(
    Layer.effect(
      HttpClient.HttpClient,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        return HttpClient.transformResponse(client, (effect) =>
          capResponse(effect).pipe(
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          ),
        );
      }),
    ),
  ),
);

export const layer = Layer.merge(GitHubGraphQlAuth.layer, layerProtocol);

/**
 * Isolate credentials (pinned, or chosen for the repository) and rate-limit scopes; transport
 * URLs already separate hosts.
 */
export const batchKey = (context: Context.Context<GitHubGraphQlTarget>) => {
  const scoped = Context.getOrElse(
    context,
    GitHubRequestPolicy.GitHubCredentialRepository,
    () => null,
  );
  return JSON.stringify([
    Context.getOrElse(context, GitHubRequestPolicy.PinnedGitHubCredential, () => null)
      ?.credentialFingerprint ?? null,
    // A repository whose credential could not be chosen batches alone, never under another's.
    scoped === null ? null : (scoped.held?.fingerprint ?? `unchosen:${scoped.repository}`),
    Context.getOrElse(context, SourceControlRateLimit.CredentialScope, () => ""),
  ]);
};

const fromClientError = (
  target: { readonly host: string; readonly operation: string },
  error: GraphQLClientError.GraphQLClientError,
):
  | GitHubRequestPolicy.GitHubApiNotFoundError
  | GitHubRequestPolicy.GitHubApiResponseError
  | GraphQLClientError.GraphQLClientError => {
  const reason = error.reason;
  if (reason._tag !== "ResponseError") return error;
  const context = {
    host: normalizeHost(target.host),
    operation: target.operation,
    githubErrors: describeErrors(error),
  };
  return isNotFoundOnly(error)
    ? new GitHubRequestPolicy.GitHubApiNotFoundError({ ...context, ...refusedCredential(error) })
    : new GitHubRequestPolicy.GitHubApiResponseError({
        ...context,
        status: reason.status ?? 200,
        githubErrorTypes: reason.errors.map((graphQlError) =>
          typeof graphQlError["type"] === "string" ? graphQlError["type"] : null,
        ),
      });
};

/** Map response errors to policy errors; callers map decode errors to read errors. */
export const call: {
  (
    target: GitHubGraphQlTarget["Service"],
  ): <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<
    A,
    E | GitHubRequestPolicy.GitHubApiNotFoundError | GitHubRequestPolicy.GitHubApiResponseError,
    Exclude<R, GitHubGraphQlTarget>
  >;
  <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    target: GitHubGraphQlTarget["Service"],
  ): Effect.Effect<
    A,
    E | GitHubRequestPolicy.GitHubApiNotFoundError | GitHubRequestPolicy.GitHubApiResponseError,
    Exclude<R, GitHubGraphQlTarget>
  >;
} = dual(2, <A, E, R>(effect: Effect.Effect<A, E, R>, target: GitHubGraphQlTarget["Service"]) =>
  effect.pipe(
    Effect.mapError((error) =>
      GraphQLClientError.isGraphQLClientError(error)
        ? (fromClientError(target, error) as
            | E
            | GitHubRequestPolicy.GitHubApiNotFoundError
            | GitHubRequestPolicy.GitHubApiResponseError)
        : error,
    ),
    Effect.provideService(GitHubGraphQlTarget, target),
  ),
);
