import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

import { gitLabUploadApiUrl, parseGitLabUpload } from "../shared/gitLabMedia.ts";

import * as GitLabCliCredentials from "./GitLabCliCredentials.ts";
import * as GitLabCredentials from "./GitLabCredentials.ts";

const PUBLIC_HOST = "gitlab.com";
const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

export const make = Effect.gen(function* () {
  const credentials = yield* GitLabCredentials.GitLabCredentials;
  const cliCredentials = yield* GitLabCliCredentials.GitLabCliCredentials;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);

  /** Follows redirects by hand so `authorization` reaches only `origin`, not object storage. */
  const fetchFollowingRedirects = Effect.fnUntraced(function* (
    url: string,
    headers: Readonly<Record<string, string>>,
    credential: { readonly origin: string; readonly authorization: string } | null,
  ) {
    let target = url;
    for (let hop = 0; ; hop += 1) {
      const authorization =
        credential !== null && new URL(target).origin === credential.origin
          ? credential.authorization
          : null;
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target).pipe(
            HttpClientRequest.setHeaders({
              ...headers,
              // The bytes are streamed straight through, so never let an encoding layer in.
              "accept-encoding": "identity",
              ...(authorization === null ? {} : { authorization }),
            }),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          // An upload's secret path segment grants access; keep it out of tracing spans.
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        );
      const location = response.headers.location;
      if (response.status === 304 || response.status < 300 || response.status >= 400) {
        return response;
      }
      if (!location || hop >= MAX_REDIRECTS) return null;
      const next = URL.parse(location, target);
      if (next === null || next.protocol !== "https:" || next.username || next.password) {
        return null;
      }
      target = next.toString();
    }
  });

  /** The saved or environment token when it belongs to `origin`, else the `glab` login. */
  const tokenFor = Effect.fnUntraced(function* (origin: string, host: string) {
    const saved = yield* credentials.resolve(origin);
    if (Option.isSome(saved) && URL.parse(saved.value.origin)?.origin === origin) {
      return Option.some(saved.value.token);
    }
    return yield* cliCredentials.get(host);
  });

  /**
   * Reads the upload through the API, with the token for its host if there is one; a public
   * project needs none. GitLab before 17.4 has no such route, so there the upload URL itself is
   * read, which gitlab.com answers with a 404 without a session.
   */
  return Effect.fn("GitLabMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const url = new URL(request.url);
    const upload = parseGitLabUpload(url);
    if (upload === null) return null;
    const token = yield* tokenFor(upload.origin, url.host).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("GitLab media is not fetched for this host.", {
          host: url.host,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
    if (token === null) return null;
    // Anyone can write the URL into a body, so only a host with a token or login here, or the
    // public GitLab, is ever asked.
    if (Option.isNone(token) && url.host !== PUBLIC_HOST) return null;
    const fetchApi = (
      credential: { readonly origin: string; readonly authorization: string } | null,
    ) => fetchFollowingRedirects(gitLabUploadApiUrl(upload), request.headers, credential);
    let response = yield* fetchApi(
      Option.isNone(token)
        ? null
        : { origin: upload.origin, authorization: `Bearer ${Redacted.value(token.value)}` },
    );
    if (Option.isSome(token) && response?.status === 401) {
      yield* cliCredentials.invalidate(url.host);
      response = yield* fetchApi(null);
    }
    if (response !== null && response.status < 400) return response;
    return yield* fetchFollowingRedirects(request.url, request.headers, null);
  });
});
