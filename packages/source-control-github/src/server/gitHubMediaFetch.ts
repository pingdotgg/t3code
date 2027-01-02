import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  GITHUB_CREDENTIALED_MEDIA_HOSTS,
  gitHubEnterpriseMediaHost,
  gitHubLfsMediaUrl,
  gitHubReleaseAsset,
  type GitHubReleaseAsset,
} from "../shared/gitHubMedia.ts";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

/** A private release's bytes download only through the API, by asset id. */
const API_HOST = "api.github.com";

/**
 * Everything a redirect leads to — the presigned object stores GitHub hands assets off to —
 * authorizes with its own signature, and some of them reject a request that also carries a
 * bearer token.
 */
const isCredentialedHost = (url: string) => {
  const target = URL.parse(url);
  return (
    target !== null &&
    target.protocol === "https:" &&
    target.port === "" &&
    (target.hostname.toLowerCase() === API_HOST ||
      GITHUB_CREDENTIALED_MEDIA_HOSTS.has(target.hostname.toLowerCase()))
  );
};

const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const MEDIA_CONTENT_TYPE_PATTERN = /^(?:image|video|audio)\/[\w!#$&^.+-]+$/i;
const ATTACHMENT_PATH_PATTERN =
  /^\/(?:user-attachments\/assets\/[\w-]+|[^/]+\/[^/]+\/assets\/\d+\/[\w-]+)$/u;
const LEGACY_ATTACHMENT_REPOSITORY_PATTERN = /^\/([^/]+\/[^/]+)\/assets\//u;
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/u;
// GitHub's signed upload links last about five minutes.
const SIGNED_URL_CACHE_TTL_MS = 4 * 60_000;
const SIGNED_URL_CACHE_MAX_ENTRIES = 64;

const decodeRelease = Schema.decodeUnknownEffect(
  Schema.Struct({
    truncated: Schema.Literal(false),
    body: Schema.fromJsonString(
      Schema.Struct({
        assets: Schema.Array(
          Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)), name: Schema.String }),
        ),
      }),
    ),
  }),
);

const CONTENTS_RAW_ACCEPT = "application/vnd.github.raw";
const MAX_REF_SEGMENTS = 3;

const decodeSegments = (segments: ReadonlyArray<string>) => {
  const joined = segments.join("/");
  try {
    return decodeURIComponent(joined);
  } catch {
    return joined;
  }
};

/**
 * Enterprise Server's web routes ignore a token and its `raw.` subdomain exists only with
 * subdomain isolation, so a file is read through the Contents API. A branch can contain slashes,
 * so each split of `<ref>/<path>` is a candidate, shortest ref first.
 */
const enterpriseContentsReads = (target: URL, host: string, repository: string) => {
  const refAndPath = target.pathname.split("/").slice(3);
  const contents = `${GitHubRequestPolicy.gitHubApiUrls(host).rest}/repos/${repository}/contents`;
  return refAndPath
    .slice(0, -1)
    .slice(0, MAX_REF_SEGMENTS)
    .map((_, index) => {
      const read = new URL(`${contents}/${refAndPath.slice(index + 1).join("/")}`);
      read.searchParams.set("ref", decodeSegments(refAndPath.slice(0, index + 1)));
      return read.toString();
    });
};

const contentTypeOf = (response: HttpClientResponse.HttpClientResponse) =>
  response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

/** The repository an upload has to be rendered in, or `undefined` when it is not an upload. */
const uploadRepository = (request: SourceControlMediaRequest) => {
  const target = URL.parse(request.url);
  if (
    target === null ||
    target.protocol !== "https:" ||
    target.hostname !== "github.com" ||
    target.port !== "" ||
    target.username !== "" ||
    target.password !== "" ||
    !ATTACHMENT_PATH_PATTERN.test(target.pathname)
  ) {
    return undefined;
  }
  // A legacy upload names its repository; one the caller supplies cannot override that.
  const repository =
    LEGACY_ATTACHMENT_REPOSITORY_PATTERN.exec(target.pathname)?.[1] ?? request.repository;
  // An unusable explicit context must not fall back to an unrelated checkout.
  return repository !== undefined && REPOSITORY_PATTERN.test(repository) ? repository : undefined;
};

export const make = Effect.gen(function* () {
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const rest = yield* GitHubRest.GitHubRest;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const signedUrls = new Map<string, { readonly at: number; readonly url: string }>();

  // Read on every fetch, so media loads as soon as the user signs in.
  const credential = (repository: string | undefined, host = "github.com") =>
    Effect.suspend(() =>
      credentials.get(
        host,
        repository !== undefined && REPOSITORY_PATTERN.test(repository) ? repository : null,
      ),
    ).pipe(Effect.orElseSucceed(() => null));

  const fetchFollowingRedirects = Effect.fnUntraced(function* (
    url: string,
    headers: Readonly<Record<string, string>>,
    token: Redacted.Redacted<string> | null,
    enterpriseHost?: string,
  ) {
    let target = url;
    for (let hop = 0; ; hop += 1) {
      // Enterprise uploads redirect to signed storage on the same host, which rejects a token.
      const authorize =
        enterpriseHost === undefined
          ? isCredentialedHost(target)
          : hop === 0 && URL.parse(target)?.origin === `https://${enterpriseHost}`;
      const authorization = token !== null && authorize ? `Bearer ${Redacted.value(token)}` : null;
      const response: HttpClientResponse.HttpClientResponse = yield* httpClient
        .execute(
          HttpClientRequest.get(target).pipe(
            HttpClientRequest.setHeaders({
              ...headers,
              ...(URL.parse(target)?.hostname === API_HOST
                ? { "x-github-api-version": "2022-11-28", "user-agent": "t3code" }
                : {}),
              // The bytes are streamed straight through, so never let an encoding layer in.
              "accept-encoding": "identity",
              ...(authorization === null ? {} : { authorization }),
            }),
          ),
        )
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, MANUAL_REDIRECT),
          // A signed URL's query string is a bearer capability; keep it out of tracing spans.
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

  // An organization with SAML SSO answers a token-authenticated upload request with its sign-in
  // page. Rendering the link as markdown in the repository's context hands back a signed URL.
  const renderSignedUrl = Effect.fnUntraced(function* (url: string, repository: string) {
    const rendered = yield* rest
      .withRepositoryAccount(
        { host: "github.com", repository },
        rest.rest({
          host: "github.com",
          operation: "renderMarkdown",
          method: "POST",
          path: "markdown",
          accept: "text/html",
          body: { text: `![](${url})`, mode: "gfm", context: repository },
        }),
      )
      .pipe(Effect.orElseSucceed(() => null));
    if (rendered === null || rendered.status !== 200 || rendered.truncated) return null;
    for (const match of rendered.body.matchAll(/<img\b[^>]*\ssrc\s*=\s*(["'])(.*?)\1/giu)) {
      const signed = URL.parse(match[2]?.replaceAll("&amp;", "&") ?? "");
      if (
        signed?.protocol === "https:" &&
        signed.hostname === "private-user-images.githubusercontent.com" &&
        signed.port === "" &&
        signed.username === "" &&
        signed.password === "" &&
        signed.searchParams.get("jwt")
      ) {
        return signed.toString();
      }
    }
    return null;
  });

  const fetchReleaseAsset = Effect.fnUntraced(function* (
    release: GitHubReleaseAsset,
    headers: Readonly<Record<string, string>>,
    held: GitHubRequestPolicy.GitHubHeldCredential,
  ) {
    const path = `repos/${encodeURIComponent(release.owner)}/${encodeURIComponent(release.repo)}/releases`;
    // The asset id is only good for the credential that could see the release.
    const metadata = yield* rest
      .rest({
        host: "github.com",
        operation: "getReleaseByTag",
        path: `${path}/tags/${encodeURIComponent(release.tag)}`,
      })
      .pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: held.token,
          credentialFingerprint: held.fingerprint,
          ...(held.source === undefined ? {} : { source: held.source }),
        }),
      );
    const decoded = yield* decodeRelease(metadata);
    const match = decoded.body.assets.find((candidate) => candidate.name === release.name);
    if (match === undefined) return null;
    return yield* fetchFollowingRedirects(
      `https://${API_HOST}/${path}/assets/${match.id}`,
      { ...headers, accept: "application/octet-stream" },
      held.token,
    );
  });

  return Effect.fn("GitHubMediaFetch.fetchMedia")(function* (request: SourceControlMediaRequest) {
    const target = URL.parse(request.url);
    const enterprise = target && gitHubEnterpriseMediaHost(target, request.host);
    if (target && enterprise) {
      const upload = target.host === enterprise && ATTACHMENT_PATH_PATTERN.test(target.pathname);
      const repository = upload
        ? (LEGACY_ATTACHMENT_REPOSITORY_PATTERN.exec(target.pathname)?.[1] ?? request.repository)
        : target.pathname.split("/").slice(1, 3).join("/");
      // Only contact an Enterprise Server the user has signed in to.
      const signedIn = yield* credential(repository, enterprise);
      if (signedIn === null) return null;
      if (upload) {
        return yield* fetchFollowingRedirects(
          request.url,
          request.headers,
          signedIn.token,
          enterprise,
        );
      }
      if (!repository || !REPOSITORY_PATTERN.test(repository)) return null;
      let response: HttpClientResponse.HttpClientResponse | null = null;
      for (const read of enterpriseContentsReads(target, enterprise, repository)) {
        response = yield* fetchFollowingRedirects(
          read,
          { ...request.headers, accept: CONTENTS_RAW_ACCEPT },
          signedIn.token,
          enterprise,
        );
        if (response?.status !== 404) break;
      }
      return response;
    }
    const release = target === null ? null : gitHubReleaseAsset(target);
    if (release !== null) {
      // The release's own repository picks the account, as a legacy upload's does.
      const repository = `${release.owner}/${release.repo}`;
      let held = yield* Effect.option(rest.credential("github.com", { repository }));
      while (Option.isSome(held)) {
        const viaApi = yield* fetchReleaseAsset(release, request.headers, held.value).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (viaApi !== null && viaApi.status < 400) return viaApi;
        // The app reaches only repositories it is installed on; the user's own token may see more.
        held =
          held.value.source === "app"
            ? yield* Effect.option(rest.credential("github.com", { personal: true, repository }))
            : Option.none();
      }
      // A public release loads without the token, which a release download never needs.
      return yield* fetchFollowingRedirects(request.url, request.headers, null);
    }
    const upload = uploadRepository(request);
    const account = upload ?? request.repository;
    const signedIn = yield* credential(account);
    const repository = signedIn === null ? undefined : upload;
    const cacheKey =
      signedIn === null || repository === undefined
        ? null
        : [signedIn.fingerprint, repository, request.url].map(encodeURIComponent).join("|");
    const now = yield* Clock.currentTimeMillis;
    const cached = cacheKey === null ? undefined : signedUrls.get(cacheKey);
    let response: HttpClientResponse.HttpClientResponse | null;
    if (cacheKey !== null && cached !== undefined && now - cached.at < SIGNED_URL_CACHE_TTL_MS) {
      response = yield* fetchFollowingRedirects(cached.url, request.headers, null);
      if (response === null || response.status >= 400) signedUrls.delete(cacheKey);
      // A signed URL can expire before its TTL; only then is a fresh one worth rendering.
      if (response?.status !== 403) return response;
    } else {
      if (cacheKey !== null) signedUrls.delete(cacheKey);
      response = yield* fetchFollowingRedirects(
        request.url,
        request.headers,
        signedIn?.token ?? null,
      );
      const lfsUrl = gitHubLfsMediaUrl(request.url);
      if (lfsUrl !== null && response !== null && contentTypeOf(response) === "text/plain") {
        const lfs = yield* fetchFollowingRedirects(
          lfsUrl,
          request.headers,
          signedIn?.token ?? null,
        );
        if (
          lfs?.status === 304 ||
          ((lfs?.status === 200 || lfs?.status === 206) &&
            MEDIA_CONTENT_TYPE_PATTERN.test(contentTypeOf(lfs)))
        ) {
          return lfs;
        }
      }
      if (response === null || contentTypeOf(response) !== "text/html") return response;
    }
    if (cacheKey === null || repository === undefined || signedIn === null) return response;
    const signed = yield* renderSignedUrl(request.url, repository);
    if (signed === null) return response;
    const media = yield* fetchFollowingRedirects(signed, request.headers, null);
    if (
      (media?.status === 200 || media?.status === 206) &&
      MEDIA_CONTENT_TYPE_PATTERN.test(contentTypeOf(media))
    ) {
      // The render can run under another account if the user switched mid-request.
      const current = yield* credential(account);
      if (current?.fingerprint === signedIn.fingerprint) {
        if (signedUrls.size >= SIGNED_URL_CACHE_MAX_ENTRIES) {
          const oldest = signedUrls.keys().next().value;
          if (oldest !== undefined) signedUrls.delete(oldest);
        }
        signedUrls.set(cacheKey, { at: now, url: signed });
      }
    }
    return media;
  });
});
