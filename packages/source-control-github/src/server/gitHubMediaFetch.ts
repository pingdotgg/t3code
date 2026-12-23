import type { SourceControlMediaRequest } from "@t3tools/source-control-core/server/driver";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  GITHUB_COMMIT_SHA_PATTERN,
  GITHUB_CREDENTIALED_MEDIA_HOSTS,
  gitHubEnterpriseMediaHost,
  GITHUB_LFS_MEDIA_HOST,
  GITHUB_RAW_MEDIA_HOST,
  gitHubLfsMediaUrl,
  gitHubReleaseAsset,
  type GitHubReleaseAsset,
} from "../shared/gitHubMedia.ts";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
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
    target.username === "" &&
    target.password === "" &&
    (target.hostname.toLowerCase() === API_HOST ||
      GITHUB_CREDENTIALED_MEDIA_HOSTS.has(target.hostname.toLowerCase())) &&
    !target.searchParams.has("token") &&
    !target.searchParams.has("jwt")
  );
};

const MAX_REDIRECTS = 3;
const MANUAL_REDIRECT: RequestInit = { redirect: "manual" };
const MEDIA_CONTENT_TYPE_PATTERN = /^(?:image|video|audio)\/[\w!#$&^.+-]+$/i;
const ATTACHMENT_PATH_PATTERN =
  /^\/(?:user-attachments\/assets\/[\w-]+|[^/]+\/[^/]+\/assets\/\d+\/[\w-]+)$/u;
const LEGACY_ATTACHMENT_REPOSITORY_PATTERN = /^\/([^/]+\/[^/]+)\/assets\//u;
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/u;
const MAX_REF_PREFIX_CANDIDATES = 6;
const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";
const LFS_POINTER_MAX_BYTES = 1024;
const LFS_CONTENTS_MAX_RESPONSE_BYTES = 64 * 1024;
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

type MediaResponse = HttpClientResponse.HttpClientResponse | null;
type HeldCredential = GitHubRequestPolicy.GitHubHeldCredential;

const decodeContentsFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("file"),
      download_url: Schema.NullOr(Schema.String),
      encoding: Schema.optional(Schema.String),
      content: Schema.optional(Schema.String),
    }),
  ),
);

const contentTypeOf = (response: HttpClientResponse.HttpClientResponse) =>
  response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

const isBareHttps = (u: URL | null): u is URL =>
  u !== null && u.protocol === "https:" && u.port === "" && u.username === "" && u.password === "";

const isLfsMedia = (r: MediaResponse) =>
  r !== null &&
  (r.status === 304 ||
    ((r.status === 200 || r.status === 206) &&
      (MEDIA_CONTENT_TYPE_PATTERN.test(contentTypeOf(r)) ||
        contentTypeOf(r) === "application/octet-stream")));

const isAuthFailure = (r: MediaResponse) =>
  r !== null && (r.status === 401 || r.status === 403 || r.status === 404);

const isPlainTextOk = (r: MediaResponse) =>
  r !== null && (r.status === 200 || r.status === 206) && contentTypeOf(r) === "text/plain";

// The raw host labels by extension, so an SVG's LFS pointer arrives as image/svg+xml.
const isSvgOk = (r: MediaResponse) => r?.status === 200 && contentTypeOf(r) === "image/svg+xml";

const rawIndicatesLfs = (r: MediaResponse) => {
  if (r === null) return false;
  if (r.status !== 416 && !isPlainTextOk(r) && !isSvgOk(r)) return false;
  const size =
    r.status === 200
      ? Number(r.headers["content-length"])
      : Number(/\/(\d+)$/.exec(r.headers["content-range"] ?? "")?.[1]);
  return !(Number.isFinite(size) && size > LFS_POINTER_MAX_BYTES);
};

const cancelResponse = (r: MediaResponse | undefined) => {
  const web = r == null ? Option.none() : HttpClientResponse.toWeb(r);
  if (Option.isSome(web)) void web.value.body?.cancel().catch(() => undefined);
};

const drop = <T>(discarded: MediaResponse | undefined, kept: T): T => {
  cancelResponse(discarded);
  return kept;
};

const errorOrNull = (r: MediaResponse) => (r === null || r.status >= 400 ? r : drop(r, null));

const validRawOrError = (r: MediaResponse) =>
  isLfsMedia(r) || isPlainTextOk(r) ? r : errorOrNull(r);

const peekLfsPointer = (r: MediaResponse) =>
  Effect.promise(async () => {
    if (r?.status !== 200 || !(isPlainTextOk(r) || isSvgOk(r))) return null;
    const web = HttpClientResponse.toWeb(r);
    if (Option.isNone(web)) return null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      reader = web.value.clone().body?.getReader();
      if (reader === undefined) return null;
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((total += value.byteLength) > LFS_POINTER_MAX_BYTES) return null;
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      return text.startsWith(LFS_POINTER_PREFIX) ? text : null;
    } catch {
      return null;
    } finally {
      // Do not await cancel on a tee() clone branch: it only settles once the original cancels.
      void reader?.cancel().catch(() => undefined);
    }
  });

const badPart = (p: string) => !p || p === "." || p === ".." || p.includes("\0");

const parseLfsTarget = (url: string) => {
  const target = URL.parse(url);
  if (!isBareHttps(target)) return null;
  const host = target.hostname.toLowerCase();
  const isDirectMediaHost = host === GITHUB_LFS_MEDIA_HOST;
  if (host !== GITHUB_RAW_MEDIA_HOST && !isDirectMediaHost) return null;
  const segments = target.pathname.split("/").slice(1);
  if ((isDirectMediaHost && segments.shift() !== "media") || segments.length < 4) return null;
  const [owner, repo, ...restRaw] = segments;
  const repository = `${owner}/${repo}`;
  if (!REPOSITORY_PATTERN.test(repository)) return null;
  const rest = restRaw.map((s) => s.replace(/(?:%[0-9a-fA-F]{2})+/g, safeDecodeURIComponent));
  const first = rest[0]!;
  const explicitRef =
    first === "refs" && (rest[1] === "heads" || rest[1] === "tags") && rest.length >= 4;
  const refIdx = explicitRef ? 2 : 0;
  if (
    rest.some((p, i) => (i === refIdx ? p.split("/").some(badPart) : badPart(p) || p.includes("/")))
  ) {
    return null;
  }
  const hasEncodedSlash = rest[refIdx]!.includes("/");
  const start = hasEncodedSlash
    ? refIdx + 1
    : GITHUB_COMMIT_SHA_PATTERN.test(first)
      ? 1
      : explicitRef
        ? 3
        : 1;
  const end =
    hasEncodedSlash || GITHUB_COMMIT_SHA_PATTERN.test(first)
      ? start
      : Math.min(rest.length - 1, start + MAX_REF_PREFIX_CANDIDATES - 1);
  const candidates: Array<{ readonly ref: string; readonly path: ReadonlyArray<string> }> = [];
  for (let split = start; split <= end; split += 1) {
    candidates.push({ ref: rest.slice(0, split).join("/"), path: rest.slice(split) });
  }
  const encodedRest = restRaw.join("/");
  return {
    repository,
    isDirectMediaHost,
    rawUrl: `https://${GITHUB_RAW_MEDIA_HOST}/${repository}/${encodedRest}`,
    cacheUrl: `https://${GITHUB_LFS_MEDIA_HOST}/media/${repository.toLowerCase()}/${encodedRest}`,
    candidates,
  };
};

type LfsTarget = NonNullable<ReturnType<typeof parseLfsTarget>>;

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
  const rest = yield* GitHubRest.GitHubRest;
  const appAccess = yield* GitHubAppAccess.GitHubAppAccess;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const signedUrls = new Map<string, { readonly at: number; readonly url: string }>();

  // `repository` is pre-validated against REPOSITORY_PATTERN. Uses GitHubAppAccess.credentialFor
  // so uncovered repos keep personal logins while covered/App-only repos match the pinned sign-in.
  const credential = (repository: string | undefined, personal = false, host = "github.com") =>
    Effect.suspend(() =>
      personal
        ? rest.credential(host, { personal: true, repository: repository ?? null })
        : repository !== undefined
          ? appAccess.credentialFor(host, repository)
          : rest
              .credential(host, { personal: true, repository: null })
              .pipe(Effect.catch(() => rest.credential(host, { repository: null }))),
    ).pipe(Effect.orElseSucceed(() => null));

  const restAs = (
    signedIn: HeldCredential,
    repository: string,
    input: GitHubRest.GitHubRestInput,
  ) =>
    rest.withRepositoryAccount({ host: "github.com", repository }, rest.rest(input)).pipe(
      Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
        host: "github.com",
        token: signedIn.token,
        credentialFingerprint: signedIn.fingerprint,
        ...(signedIn.source === undefined ? {} : { source: signedIn.source }),
        ...(signedIn.account === undefined ? {} : { account: signedIn.account }),
      }),
    );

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
      cancelResponse(response);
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
  const renderSignedUrl = Effect.fn("GitHubMediaFetch.renderSignedUrl")(function* (
    url: string,
    repository: string,
    signedIn: HeldCredential,
  ) {
    const rendered = yield* restAs(signedIn, repository, {
      host: "github.com",
      operation: "renderMarkdown",
      method: "POST",
      path: "markdown",
      accept: "text/html",
      body: { text: `![](${url})`, mode: "gfm", context: repository },
    }).pipe(Effect.orElseSucceed(() => null));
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

  // Private-repo media.githubusercontent.com rejects Bearer auth with 404; Contents API returns a
  // short-lived signed download_url that serves the LFS object without Bearer auth.
  const resolveSignedLfsUrl = Effect.fn("GitHubMediaFetch.resolveSignedLfsUrl")(function* (
    target: LfsTarget,
    accountRepository: string,
    signedIn: HeldCredential,
    expectedPointer: string,
  ) {
    const failed = (status: number) => Effect.succeed({ _tag: "failed" as const, status });
    const next = () => Effect.succeed({ _tag: "next" as const });
    let sawNonLfs = false;
    for (const candidate of target.candidates) {
      const encodedPath = candidate.path.map(encodeURIComponent).join("/");
      const result = yield* restAs(signedIn, accountRepository, {
        host: "github.com",
        operation: "getLfsMediaDownloadUrl",
        path: `repos/${target.repository}/contents/${encodedPath}?ref=${encodeURIComponent(candidate.ref)}`,
        maxResponseBytes: LFS_CONTENTS_MAX_RESPONSE_BYTES,
      }).pipe(
        Effect.map((response) => ({ _tag: "ok" as const, response })),
        Effect.catchTags({
          GitHubApiNotFoundError: next,
          GitHubApiResponseError: (e) =>
            e.status === 422 ? next() : failed(e.status >= 400 && e.status <= 599 ? e.status : 502),
          GitHubApiRateLimitError: () => failed(429),
          SourceControlRateLimitPausedError: () => failed(429),
          GitHubApiAuthenticationError: () => failed(401),
          GitHubApiRequestError: () => failed(502),
        }),
        Effect.orElseSucceed(() => ({ _tag: "failed" as const, status: 502 })),
      );
      if (result._tag === "next") continue;
      if (result._tag !== "ok" || result.response.status !== 200) {
        const status = result._tag === "ok" ? result.response.status : result.status;
        return { url: null, status: status >= 400 ? status : 502 };
      }
      if (result.response.truncated) {
        const head = result.response.body.trimStart()[0];
        if (head === "[" || head === "{") {
          if (head === "{") sawNonLfs = true;
          continue;
        }
        return { url: null, status: 502 };
      }
      const decoded = decodeContentsFile(result.response.body);
      if (Option.isNone(decoded) || decoded.value.download_url === null) continue;
      const signed = URL.parse(decoded.value.download_url);
      if (signed?.hostname.toLowerCase() === GITHUB_RAW_MEDIA_HOST) {
        sawNonLfs = true;
        continue;
      }
      if (
        !isBareHttps(signed) ||
        signed.hostname.toLowerCase() !== GITHUB_LFS_MEDIA_HOST ||
        !signed.searchParams.get("token")
      ) {
        return { url: null, status: undefined };
      }
      const content =
        decoded.value.encoding === "base64" && decoded.value.content !== undefined
          ? Buffer.from(decoded.value.content, "base64").toString("utf8")
          : null;
      if (content !== expectedPointer) continue;
      return { url: signed.toString(), status: undefined };
    }
    return { url: null, status: sawNonLfs ? 502 : undefined };
  });

  const cachedSignedUrl = (cacheKey: string | null, now: number) => {
    if (cacheKey === null) return null;
    const entry = signedUrls.get(cacheKey);
    if (entry !== undefined && now - entry.at >= 0 && now - entry.at < SIGNED_URL_CACHE_TTL_MS) {
      return entry.url;
    }
    signedUrls.delete(cacheKey);
    return null;
  };

  const storeSigned = (
    key: string,
    signedIn: HeldCredential,
    account: string | undefined,
    personal: boolean,
    at: number,
    url: string,
  ) =>
    credential(account, personal).pipe(
      Effect.map((current) => {
        if (current?.fingerprint !== signedIn.fingerprint) return;
        signedUrls.delete(key);
        if (signedUrls.size >= SIGNED_URL_CACHE_MAX_ENTRIES) {
          const oldest = signedUrls.keys().next().value;
          if (oldest !== undefined) signedUrls.delete(oldest);
        }
        signedUrls.set(key, { at, url });
      }),
    );

  const fetchLfsMedia = Effect.fnUntraced(function* (
    request: SourceControlMediaRequest,
    target: LfsTarget,
    account: string | undefined,
    signedIn: HeldCredential | null,
    personal: boolean,
  ) {
    const get = fetchFollowingRedirects;
    const cacheKey =
      signedIn === null
        ? null
        : [signedIn.fingerprint, "lfs", target.repository.toLowerCase(), target.cacheUrl]
            .map(encodeURIComponent)
            .join("|");
    const now = yield* Clock.currentTimeMillis;
    const cachedUrl = cachedSignedUrl(cacheKey, now);
    let rawPointer: MediaResponse = null;
    let lfsError: MediaResponse = null;

    if (cachedUrl !== null) {
      const hit = yield* get(cachedUrl, request.headers, null);
      if (isLfsMedia(hit)) return hit;
      signedUrls.delete(cacheKey!);
      if (!isAuthFailure(hit)) {
        if (hit === null || hit.status >= 400) return hit;
        cancelResponse(hit);
      } else {
        lfsError = hit;
      }
    } else {
      let effectiveUrl = request.url;
      let res = yield* get(effectiveUrl, request.headers, signedIn?.token ?? null);
      if (
        !target.isDirectMediaHost &&
        signedIn !== null &&
        isAuthFailure(res) &&
        !isCredentialedHost(effectiveUrl)
      ) {
        cancelResponse(res);
        effectiveUrl = target.rawUrl;
        res = yield* get(effectiveUrl, request.headers, signedIn.token);
      }
      if (target.isDirectMediaHost) {
        if (isLfsMedia(res) || isPlainTextOk(res)) return res;
        if (!isAuthFailure(res)) return errorOrNull(res);
        if (signedIn === null) return res;
        const raw = yield* get(target.rawUrl, request.headers, signedIn.token);
        if (!rawIndicatesLfs(raw)) return drop(res, validRawOrError(raw));
        rawPointer = raw;
        lfsError = res;
      } else {
        const lfsUrl = gitHubLfsMediaUrl(effectiveUrl);
        if (lfsUrl === null || !rawIndicatesLfs(res)) return validRawOrError(res);
        // The media host has no copy of an ordinary SVG.
        if (isSvgOk(res) && (yield* peekLfsPointer(res)) === null) return res;
        const lfs = yield* get(lfsUrl, request.headers, signedIn?.token ?? null);
        if (isLfsMedia(lfs)) return drop(res, lfs);
        if (isPlainTextOk(lfs)) return res?.status === 416 ? drop(res, lfs) : drop(lfs, res);
        if (!isAuthFailure(lfs)) return drop(res, errorOrNull(lfs));
        if (signedIn === null) return drop(res, lfs);
        rawPointer = res;
        lfsError = lfs;
      }
    }

    if (cacheKey === null || signedIn === null) return lfsError;
    const probe =
      rawPointer?.status === 200 ? rawPointer : yield* get(target.rawUrl, {}, signedIn.token);
    if (probe === null || probe.status >= 400) {
      return drop(rawPointer === probe ? null : rawPointer, drop(lfsError, probe));
    }
    const expectedPointer = yield* peekLfsPointer(probe);
    if (expectedPointer === null) {
      cancelResponse(lfsError);
      if (rawPointer !== null)
        return drop(probe === rawPointer ? null : probe, validRawOrError(rawPointer));
      if (Object.keys(request.headers).length === 0) return validRawOrError(probe);
      cancelResponse(probe);
      return validRawOrError(yield* get(target.rawUrl, request.headers, signedIn.token));
    }
    cancelResponse(probe);
    if (rawPointer !== probe) cancelResponse(rawPointer);

    const resolved = yield* resolveSignedLfsUrl(
      target,
      account ?? target.repository,
      signedIn,
      expectedPointer,
    );
    if (resolved.url === null) {
      if (resolved.status === undefined) return lfsError;
      cancelResponse(lfsError);
      return HttpClientResponse.fromWeb(
        HttpClientRequest.get(request.url),
        new Response(null, { status: resolved.status }),
      );
    }
    cancelResponse(lfsError);
    const media = yield* get(resolved.url, request.headers, null);
    if (!isLfsMedia(media)) return errorOrNull(media);
    yield* storeSigned(cacheKey, signedIn, account, personal, now, resolved.url);
    return media;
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
      const signedIn = yield* credential(
        repository !== undefined && REPOSITORY_PATTERN.test(repository) ? repository : undefined,
        true,
        enterprise,
      );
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
    const lfsTarget = upload === undefined ? parseLfsTarget(request.url) : null;
    const requestRepo =
      request.repository !== undefined && REPOSITORY_PATTERN.test(request.repository)
        ? request.repository
        : undefined;
    const account = upload ?? requestRepo ?? lfsTarget?.repository;
    const initial = yield* credential(account);
    const fetchOnce = Effect.fnUntraced(function* (
      signedIn: HeldCredential | null,
      personal: boolean,
    ) {
      if (lfsTarget !== null) {
        return yield* fetchLfsMedia(request, lfsTarget, account, signedIn, personal);
      }
      const repository = signedIn === null ? undefined : upload;
      const cacheKey =
        signedIn === null || repository === undefined
          ? null
          : [signedIn.fingerprint, repository, request.url].map(encodeURIComponent).join("|");
      const now = yield* Clock.currentTimeMillis;
      const cachedUrl = cachedSignedUrl(cacheKey, now);
      let response: HttpClientResponse.HttpClientResponse | null;
      if (cachedUrl !== null) {
        response = yield* fetchFollowingRedirects(cachedUrl, request.headers, null);
        if (response === null || response.status >= 400) signedUrls.delete(cacheKey!);
        // A signed URL can expire before its TTL; only then is a fresh one worth rendering.
        if (response?.status !== 403) return response;
      } else {
        response = yield* fetchFollowingRedirects(
          request.url,
          request.headers,
          signedIn?.token ?? null,
        );
        if (response === null || contentTypeOf(response) !== "text/html") return response;
      }
      if (cacheKey === null || repository === undefined || signedIn === null) return response;
      const signed = yield* renderSignedUrl(request.url, repository, signedIn);
      if (signed === null) return response;
      const media = yield* fetchFollowingRedirects(signed, request.headers, null);
      cancelResponse(response);
      if (
        (media?.status === 200 || media?.status === 206) &&
        MEDIA_CONTENT_TYPE_PATTERN.test(contentTypeOf(media))
      ) {
        yield* storeSigned(cacheKey, signedIn, account, personal, now, signed);
      }
      return media;
    });
    const first = yield* fetchOnce(initial, false);
    if (
      initial?.source === "app" &&
      (first === null ||
        isAuthFailure(first) ||
        (upload !== undefined && contentTypeOf(first) === "text/html"))
    ) {
      const personal = yield* credential(account, true);
      if (personal !== null && personal.fingerprint !== initial.fingerprint) {
        cancelResponse(first);
        return yield* fetchOnce(personal, true);
      }
    }
    return first;
  });
});
