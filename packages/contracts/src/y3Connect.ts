import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";

export const Y3_CONNECT_PAIRING_SUBJECT = "y3-connect";
export const Y3_CONNECT_DEVICE_SUBJECT_PREFIX = `${Y3_CONNECT_PAIRING_SUBJECT}:`;
const Y3_CONNECT_SCOPED_PATH_PREFIX = "/e";

export const Y3_CONNECT_PATHS = {
  descriptor: "/v1/y3-connect",
  bind: "/v1/y3-connect/hosts/bind",
  host: "/v1/y3-connect/hosts/self",
  tunnel: "/v1/y3-connect/tunnel",
} as const;

export const Y3ConnectDescriptor = Schema.Struct({
  service: Schema.Literal("y3-connect"),
  version: Schema.Literal(1),
});

export const Y3ConnectBindingCode = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u));
export const Y3ConnectHostToken = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

const ROUTE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
export const Y3ConnectRouteId = Schema.String.check(Schema.isPattern(ROUTE_ID_PATTERN));
export type Y3ConnectRouteId = typeof Y3ConnectRouteId.Type;

const SCOPED_NAMESPACE = /^[/\\]+(?:e|%[46]5)(?=[/\\?#]|%2f|%5c|$)/iu;
const AMBIGUOUS_SCOPED_PATH = /[\\\s?#]|\/\/|\/(?:\.|%2e){1,2}(?=\/|$)/iu;
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:\/\/[^/\\?#]+([^?#]*)/iu;

export type Y3ConnectPath =
  | { readonly kind: "root"; readonly basePath: ""; readonly relativePath: string }
  | {
      readonly kind: "scoped";
      readonly routeId: Y3ConnectRouteId;
      readonly basePath: string;
      readonly relativePath: string;
    }
  | { readonly kind: "invalid" };

function formatY3ConnectBasePath(routeId?: Y3ConnectRouteId): string {
  if (routeId === undefined) return "";
  if (!ROUTE_ID_PATTERN.test(routeId)) throw new TypeError("Invalid Y3 Connect route ID.");
  return `${Y3_CONNECT_SCOPED_PATH_PREFIX}/${routeId}`;
}

/** Splits a raw pathname, not a URL or request target with its query attached. */
export function parseY3ConnectPath(pathname: string): Y3ConnectPath {
  if (!SCOPED_NAMESPACE.test(pathname)) {
    return { kind: "root", basePath: "", relativePath: pathname || "/" };
  }
  const prefix = `${Y3_CONNECT_SCOPED_PATH_PREFIX}/`;
  if (!pathname.startsWith(prefix) || AMBIGUOUS_SCOPED_PATH.test(pathname)) {
    return { kind: "invalid" };
  }
  const nextSlash = pathname.indexOf("/", prefix.length);
  const routeId = pathname.slice(prefix.length, nextSlash < 0 ? undefined : nextSlash);
  if (!ROUTE_ID_PATTERN.test(routeId)) return { kind: "invalid" };
  return {
    kind: "scoped",
    routeId,
    basePath: formatY3ConnectBasePath(routeId),
    relativePath: nextSlash < 0 ? "/" : pathname.slice(nextSlash),
  };
}

export function parseY3ConnectUrl(value: string): { url: URL; path: Y3ConnectPath } {
  const url = new URL(value);
  // WHATWG parsing can erase dot segments or turn backslashes into delimiters before routing.
  const rawPath = parseY3ConnectPath(ABSOLUTE_URL.exec(value.trimStart())?.[1] ?? "");
  const path = parseY3ConnectPath(url.pathname);
  if (
    rawPath.kind !== path.kind ||
    (rawPath.kind === "scoped" &&
      (url.username || url.password || path.kind !== "scoped" || rawPath.routeId !== path.routeId))
  ) {
    return { url, path: { kind: "invalid" } };
  }
  return { url, path };
}

export type ParsedY3ConnectPublicBaseUrl = Exclude<Y3ConnectPath, { kind: "invalid" }> & {
  readonly origin: string;
  readonly baseUrl: string;
};

export function parseY3ConnectPublicBaseUrl(value: string): ParsedY3ConnectPublicBaseUrl | null {
  if (!/^https:\/\/[^/\\\s?#]/iu.test(value) || /[\s?#\\]/u.test(value)) return null;
  try {
    const { url, path } = parseY3ConnectUrl(value);
    if (url.username || url.password || path.kind === "invalid" || path.relativePath !== "/") {
      return null;
    }
    const rawPath = ABSOLUTE_URL.exec(value)?.[1];
    if (rawPath !== path.basePath && rawPath !== `${path.basePath}/`) return null;
    return { ...path, origin: url.origin, baseUrl: `${url.origin}${path.basePath}` };
  } catch {
    return null;
  }
}

export function formatY3ConnectPublicBaseUrl(origin: string, routeId?: Y3ConnectRouteId): string {
  const parsed = parseY3ConnectPublicBaseUrl(origin);
  if (parsed?.kind !== "root") throw new TypeError("Expected a Y3 Connect HTTPS origin.");
  return `${parsed.origin}${formatY3ConnectBasePath(routeId)}`;
}

export function generateY3ConnectRouteId(): Y3ConnectRouteId {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export const Y3ConnectPublicBaseUrl = Schema.String.check(
  Schema.makeFilter((value) => parseY3ConnectPublicBaseUrl(value)?.baseUrl === value, {
    expected: "a canonical Y3 Connect HTTPS base URL",
  }),
);
export type Y3ConnectPublicBaseUrl = typeof Y3ConnectPublicBaseUrl.Type;

const publicRouteFields = {
  routeId: Schema.optionalKey(Y3ConnectRouteId),
  publicBaseUrl: Schema.optionalKey(Y3ConnectPublicBaseUrl),
};

export const Y3ConnectBindRequest = Schema.Struct({
  environmentId: EnvironmentId,
  bindingCode: Y3ConnectBindingCode,
  hostToken: Y3ConnectHostToken,
});
export type Y3ConnectBindRequest = typeof Y3ConnectBindRequest.Type;

export const Y3ConnectHost = Schema.Struct({
  environmentId: EnvironmentId,
  ...publicRouteFields,
});
export type Y3ConnectHost = typeof Y3ConnectHost.Type;

export const Y3ConnectState = Schema.Struct({
  serverOrigin: Schema.NullOr(Schema.String),
  environmentId: Schema.NullOr(EnvironmentId),
  ...publicRouteFields,
  enabled: Schema.Boolean,
  online: Schema.Boolean,
  problem: Schema.NullOr(Schema.Literals(["storage", "tunnel", "policy"])),
});
export type Y3ConnectState = typeof Y3ConnectState.Type;

export const Y3ConnectChange = Schema.Union([
  Schema.Struct({ action: Schema.Literal("enable") }),
  Schema.Struct({ action: Schema.Literal("disable") }),
  Schema.Struct({
    action: Schema.Literal("bind"),
    serverOrigin: Schema.String,
    bindingCode: Schema.String,
  }),
]);
export type Y3ConnectChange = typeof Y3ConnectChange.Type;

export const Y3ConnectProblem = Schema.Literals([
  "origin",
  "code",
  "gateway",
  "binding",
  "backend",
  "environment",
  "tunnel",
  "storage",
  "policy",
  "disable-first",
  "not-bound",
]);
export type Y3ConnectProblem = typeof Y3ConnectProblem.Type;

export const Y3ConnectChangeResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), state: Y3ConnectState }),
  Schema.Struct({ ok: Schema.Literal(false), problem: Y3ConnectProblem }),
]);
export type Y3ConnectChangeResult = typeof Y3ConnectChangeResult.Type;
