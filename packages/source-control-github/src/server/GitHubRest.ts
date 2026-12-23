import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const { gitHubApiUrls } = GitHubRequestPolicy;
type GitHubApiError = GitHubRequestPolicy.GitHubApiError;

export interface GitHubRestResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
  readonly truncated: boolean;
  /** Invalid UTF-8 indicates a binary raw file. */
  readonly invalidUtf8: boolean;
}

export interface GitHubRestInput {
  readonly host: string;
  readonly operation: string;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Relative to the API root, including query string. */
  readonly path: string;
  readonly body?: unknown;
  /** Defaults to `application/vnd.github+json`. */
  readonly accept?: string;
  /** Revalidate cached answers; 304 returns successfully without spending quota. */
  readonly ifNoneMatch?: string;
  readonly maxResponseBytes?: number;
  /** Use the status and headers for a success, but still read error bodies. */
  readonly discardSuccessBody?: boolean;
  /** Defaults to 30 seconds; a whole pull request's patch may need longer. */
  readonly timeout?: Duration.Input;
  /** Overrides `SourceControlRateLimit.Interactive` for this one request. */
  readonly allowReserve?: boolean;
}

export class GitHubRest extends Context.Service<
  GitHubRest,
  {
    readonly rest: (input: GitHubRestInput) => Effect.Effect<GitHubRestResponse, GitHubApiError>;
    readonly uploadAttachment: (input: {
      readonly repositoryId: number;
      readonly name: string;
      readonly contentType: string;
      readonly contentLength: number;
      readonly bytes: Stream.Stream<Uint8Array, unknown>;
    }) => Effect.Effect<GitHubRestResponse, GitHubApiError>;
    readonly credential: GitHubRequestPolicy.GitHubRequestPolicy["Service"]["credential"];
    readonly appCredential: GitHubRequestPolicy.GitHubRequestPolicy["Service"]["appCredential"];
    readonly withRepositoryAccount: GitHubRequestPolicy.GitHubRequestPolicy["Service"]["withRepositoryAccount"];
  }
>()("@t3tools/source-control-github/server/GitHubRest") {}

const decodeRestErrors = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.optional(Schema.String),
      errors: Schema.optional(
        Schema.Array(
          Schema.Union([
            Schema.String,
            Schema.Struct({
              message: Schema.optional(Schema.String),
              field: Schema.optional(Schema.String),
              code: Schema.optional(Schema.String),
            }),
          ]),
        ),
      ),
    }),
  ),
);

function restErrorMessages(body: string): ReadonlyArray<string> | undefined {
  return Option.match(decodeRestErrors(body), {
    onNone: () => undefined,
    onSome: (decoded) => {
      const details = (decoded.errors ?? []).flatMap((error) =>
        typeof error === "string"
          ? [error]
          : error.message !== undefined
            ? [error.message]
            : error.field !== undefined && error.code !== undefined
              ? [`${error.field} ${error.code}`]
              : [],
      );
      const messages = [...(decoded.message === undefined ? [] : [decoded.message]), ...details];
      return messages.length > 0 ? messages : undefined;
    },
  });
}

/** Accept 304 only for cache revalidation. */
function classify(input: {
  readonly answer: GitHubRestResponse;
  readonly acceptNotModified: boolean;
}): GitHubRequestPolicy.GitHubAnswer<GitHubRestResponse> {
  const { status, headers, body } = input.answer;
  const meta = { status, headers };
  const limit = GitHubRequestPolicy.rateLimitTag({ status, headers, body });
  if (limit) return { _tag: limit, ...meta };
  if (status === 401) return { _tag: "Unauthorized", ...meta };
  if (status === 404) return { _tag: "NotFound", ...meta };
  if ((status >= 200 && status < 300) || (status === 304 && input.acceptNotModified)) {
    return { _tag: "Ok", value: input.answer, ...meta };
  }
  return { _tag: "Failed", messages: restErrorMessages(body), ...meta };
}

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const scopedClient = HttpClient.withScope(httpClient);
  const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;

  const send = Effect.fn("GitHubRest.send")(function* (input: {
    readonly host: string;
    readonly operation: string;
    readonly request: HttpClientRequest.HttpClientRequest;
    readonly maxResponseBytes: number;
    readonly timeout?: Duration.Input | undefined;
    readonly allowReserve: boolean;
    readonly acceptNotModified: boolean;
    readonly discardSuccessBody: boolean;
  }) {
    const host = normalizeHost(input.host);
    // Query strings can expose SHAs or branches in traces.
    yield* Effect.annotateCurrentSpan({
      "github.kind": "rest",
      "http.request.method": input.request.method,
      "url.path": new URL(input.request.url).pathname,
    });
    return yield* policy.request(
      {
        host,
        operation: input.operation,
        // All current paths spend `core`; search would need a different resource.
        resource: "core",
        allowReserve: input.allowReserve,
        timeout: input.timeout,
      },
      (headers) =>
        Effect.gen(function* () {
          const client = input.discardSuccessBody ? scopedClient : httpClient;
          const response: HttpClientResponse.HttpClientResponse = yield* client
            .execute(input.request.pipe(HttpClientRequest.setHeaders(headers)))
            .pipe(
              // Client spans expose SHAs and branches through url.full/url.query.
              Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            );
          const { status, headers: responseHeaders } = response;
          const emptyBody = { text: "", truncated: false, invalidUtf8: false };
          const collected =
            input.discardSuccessBody && status >= 200 && status < 300
              ? emptyBody
              : yield* collectUint8StreamText({
                  stream: response.stream,
                  maxBytes: input.maxResponseBytes,
                }).pipe(
                  Effect.catchIf(
                    (error) => error.reason._tag === "EmptyBodyError",
                    () => Effect.succeed(emptyBody),
                  ),
                );
          const answer = {
            status,
            headers: responseHeaders,
            body: collected.text,
            truncated: collected.truncated,
            invalidUtf8: collected.invalidUtf8,
          };
          return classify({ answer, acceptNotModified: input.acceptNotModified });
        }).pipe(
          Effect.scoped,
          Effect.mapError(
            (cause) =>
              new GitHubRequestPolicy.GitHubApiRequestError({
                host,
                operation: input.operation,
                cause,
              }),
          ),
        ),
    );
  });

  const rest: GitHubRest["Service"]["rest"] = (input) => {
    const url = `${gitHubApiUrls(input.host).rest}/${input.path.replace(/^\/+/, "")}`;
    const base = HttpClientRequest.make(input.method ?? "GET")(url).pipe(
      HttpClientRequest.setHeader("accept", input.accept ?? "application/vnd.github+json"),
    );
    const withEtag =
      input.ifNoneMatch === undefined
        ? base
        : base.pipe(HttpClientRequest.setHeader("if-none-match", input.ifNoneMatch));
    const request =
      input.body === undefined
        ? withEtag
        : withEtag.pipe(HttpClientRequest.bodyJsonUnsafe(input.body));
    return SourceControlRateLimit.Interactive.pipe(
      Effect.flatMap((interactive) =>
        send({
          host: input.host,
          operation: input.operation,
          request,
          maxResponseBytes: input.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
          timeout: input.timeout,
          allowReserve: input.allowReserve ?? interactive,
          acceptNotModified: input.ifNoneMatch !== undefined,
          discardSuccessBody: input.discardSuccessBody === true,
        }),
      ),
    );
  };

  return GitHubRest.of({
    rest,
    uploadAttachment: Effect.fn("GitHubRest.uploadAttachment")((input) =>
      send({
        host: "github.com",
        operation: "uploadAttachment",
        request: HttpClientRequest.post("https://uploads.github.com/user-attachments/assets").pipe(
          HttpClientRequest.setHeader("accept", "application/vnd.github+json"),
          HttpClientRequest.setUrlParams({
            repository_id: String(input.repositoryId),
            name: input.name,
            content_type: input.contentType,
          }),
          HttpClientRequest.bodyStream(input.bytes, {
            contentType: "application/octet-stream",
            contentLength: input.contentLength,
          }),
        ),
        maxResponseBytes: 64 * 1024,
        timeout: Duration.minutes(3),
        allowReserve: true,
        acceptNotModified: false,
        discardSuccessBody: false,
      }),
    ),
    credential: policy.credential,
    appCredential: policy.appCredential,
    withRepositoryAccount: policy.withRepositoryAccount,
  });
});

export const layer = Layer.effect(GitHubRest, make).pipe(
  Layer.provideMerge(GitHubRequestPolicy.layer),
);

/**
 * REST and the request policy, with the credential and quota reserve the policy reads through.
 * Built once, so every GitHub reader shares one view of each quota per host. The rate-limit pause
 * comes from the server, which every host's change request reads share.
 */
export const layerWithDependencies = layer.pipe(
  Layer.provideMerge(GitHubCredentials.layer),
  Layer.provideMerge(GitHubAppSignIn.layer),
  Layer.provideMerge(GitHubQuota.layer),
);
