import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import { gitLabUploadApiUrl, parseGitLabUpload } from "../shared/gitLabMedia.ts";

import * as GitLabCredentials from "./GitLabCredentials.ts";

const PUBLIC_HOST = "gitlab.com";
const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };

export const make = Effect.gen(function* () {
  const credentials = yield* GitLabCredentials.GitLabCredentials;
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

  /**
   * Reads the upload through the API, with the `glab` login for its host if there is one; a public
   * project needs none. GitLab before 17.4 has no such route, so there the upload URL itself is
   * read, which gitlab.com answers with a 404 without a session.
   */
  return Effect.fn("GitLabMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const url = new URL(request.url);
    const upload = parseGitLabUpload(url);
    if (upload === null) return null;
    const token = yield* credentials.get(url.host);
    // Anyone can write the URL into a body, so only a host `glab` is signed in to, or the public
    // GitLab, is ever asked.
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
      yield* credentials.invalidate(url.host);
      response = yield* fetchApi(null);
    }
    if (response !== null && response.status < 400) return response;
    return yield* fetchFollowingRedirects(request.url, request.headers, null);
  });
});
