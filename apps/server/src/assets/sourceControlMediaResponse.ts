import * as Mime from "effect/http/Mime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

const FORWARDED_REQUEST_HEADERS = [
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
] as const;
const FORWARDED_304_RESPONSE_HEADERS = ["etag", "last-modified"] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
] as const;
const MEDIA_CONTENT_TYPE_PATTERN = /^(?:image|video|audio)\/[\w!#$&^.+-]+$/i;
const SVG_CONTENT_TYPE = "image/svg+xml";
// An SVG is a document: same policy the asset route gives a workspace SVG, so one embedded in a
// body cannot run script against this origin.
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const NO_STORE = "private, no-store";

/**
 * How long the upstream still lets its bytes be reused. Bytes that can never change may be kept
 * for the signed URL's whole life unless the upstream forbids storing them; anything else is kept
 * no longer than the upstream's `max-age` less the age the bytes already had when they arrived,
 * and not at all when it says nothing.
 */
function upstreamFreshSeconds(
  responseHeaders: Readonly<Record<string, string | undefined>>,
  immutable: boolean,
  elapsedSeconds: number,
): number {
  const directives = (responseHeaders["cache-control"] ?? "")
    .toLowerCase()
    .split(",")
    .map((part) => part.trim());
  if (directives.some((part) => part === "no-store" || part === "no-cache")) return 0;
  if (immutable) return Number.POSITIVE_INFINITY;
  const maxAge = directives
    .map((part) => /^max-age=(\d+)$/u.exec(part)?.[1])
    .find((value) => value !== undefined);
  if (maxAge === undefined) return 0;
  const age = Number(responseHeaders.age ?? 0);
  // An unreadable Age means the age is unknown, so nothing is fresh.
  return Number.isFinite(age) && age >= 0 ? Number(maxAge) - age - elapsedSeconds : 0;
}

export const sourceControlMediaResponse = Effect.fn(
  "SourceControlMediaResponse.sourceControlMediaResponse",
)(function* (
  asset: {
    readonly url: string;
    readonly cwd: string;
    readonly repository?: string;
    readonly host?: string;
    readonly expiresAt: number;
  },
  requestHeaders: Record<string, string | undefined>,
) {
  const requestedAt = yield* Clock.currentTimeMillis;
  const headers: Record<string, string> = {
    "cache-control": NO_STORE,
    "x-content-type-options": "nosniff",
  };
  const media = sourceControlDefinitions.mediaUrl(asset.url, asset.host);
  if (media === null) return HttpServerResponse.empty({ status: 404, headers });
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const fetchMedia = (yield* drivers.get(media.definition.kind))?.fetchMedia;
  if (fetchMedia === undefined) {
    return HttpServerResponse.empty({ status: 404, headers });
  }
  const forwarded: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = requestHeaders[name];
    if (value !== undefined) forwarded[name] = value;
  }
  // Clients that predate `repository` fall back to the repository checked out at `cwd`.
  let repository = asset.repository;
  if (repository === undefined) {
    const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const identity = yield* identities.resolve(asset.cwd).pipe(Effect.orElseSucceed(() => null));
    if (identity?.provider === media.definition.kind && identity.owner && identity.name) {
      repository = `${identity.owner}/${identity.name}`;
    }
  }
  const response = yield* fetchMedia({
    url: asset.url,
    headers: forwarded,
    ...(repository === undefined ? {} : { repository }),
    ...(asset.host === undefined ? {} : { host: asset.host }),
  });
  // Where the server holds no credential for it, the client loads the URL as it would unproxied.
  if (response === null) return HttpServerResponse.redirect(asset.url, { status: 302, headers });
  // It carries none of the upstream entity headers: a `content-length` with no body behind it
  // holds the connection open until the browser gives up on it.
  if (response.status >= 400) {
    if (response.status === 416 && response.headers["content-range"] !== undefined) {
      headers["content-range"] = response.headers["content-range"];
    }
    return HttpServerResponse.empty({
      status: response.status >= 500 ? 502 : response.status,
      headers,
    });
  }
  const cacheControlFor = (receivedAt: number) => {
    const maxAge = Math.floor(
      Math.min(
        (asset.expiresAt - receivedAt) / 1000,
        upstreamFreshSeconds(
          response.headers,
          media.immutable === true,
          Math.ceil((receivedAt - requestedAt) / 1000),
        ),
      ),
    );
    return maxAge > 0 ? `private, max-age=${maxAge}` : NO_STORE;
  };
  if (response.status === 304) {
    for (const name of FORWARDED_304_RESPONSE_HEADERS) {
      const value = response.headers[name];
      if (value !== undefined) headers[name] = value;
    }
    headers["cache-control"] = cacheControlFor(yield* Clock.currentTimeMillis);
    return HttpServerResponse.empty({ status: 304, headers });
  }
  const upstreamType =
    response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const contentType = MEDIA_CONTENT_TYPE_PATTERN.test(upstreamType)
    ? upstreamType
    : Option.getOrElse(Mime.getType(media.fileName), () => "").toLowerCase();
  if (!MEDIA_CONTENT_TYPE_PATTERN.test(contentType)) {
    return HttpServerResponse.empty({ status: 415, headers });
  }
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers[name];
    if (value !== undefined) headers[name] = value;
  }
  headers["content-type"] = contentType;
  // Measured after the upstream answered: a slow upstream uses up both lifetimes.
  headers["cache-control"] = cacheControlFor(yield* Clock.currentTimeMillis);
  if (contentType === SVG_CONTENT_TYPE) {
    headers["content-security-policy"] = SVG_CONTENT_SECURITY_POLICY;
  }
  return HttpServerResponse.stream(response.stream, {
    status: response.status,
    headers,
    contentType,
  });
});
