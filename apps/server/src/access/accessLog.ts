/**
 * One structured line per access decision, in the shape all Gils apps share (`"evt":"access"`).
 * Ids only. Logged: every deny and failure, and allows of calls needing more than `*:read`.
 */
import type { AuthEnvironmentScope } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest } from "effect/http";

export interface AccessLine {
  readonly evt: "access";
  readonly app: "t3code";
  /** The route or RPC method, never a URL (URLs can carry tickets). */
  readonly entry: string;
  /** The scope the entry point needed, which is T3's action vocabulary. */
  readonly action: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  /**
   * `user:<session id>`: T3 has one owner, and each paired browser, phone or linked environment
   * signs in as a session of its own. `anon` when no session could be found.
   */
  readonly actor: string;
  readonly resource: string;
}

const READ_SCOPE = /:read$/;

/** A read needs only `*:read` scopes; anything else is logged when allowed too. */
const isReadOnly = (scopes: ReadonlyArray<AuthEnvironmentScope>): boolean =>
  scopes.every((scope) => READ_SCOPE.test(scope));

const ID = /^[A-Za-z0-9_:.-]{1,128}$/;
const RESOURCE_KEYS = [
  ["threadId", "thread"],
  ["projectId", "project"],
  ["terminalId", "terminal"],
  ["sessionId", "session"],
  ["environmentId", "environment"],
] as const;

/** The first id the payload names, as `<type>:<id>`; ids that do not look like ids are dropped. */
export const resourceOf = (payload: unknown): string => {
  if (typeof payload !== "object" || payload === null) return "environment";
  for (const [key, type] of RESOURCE_KEYS) {
    const value: unknown = (payload as Record<string, unknown>)[key];
    if (typeof value === "string" && ID.test(value)) return `${type}:${value}`;
  }
  return "environment";
};

const write = (line: AccessLine): Effect.Effect<void> => Effect.logInfo(JSON.stringify(line));

export interface RpcDecision {
  readonly method: string;
  readonly payload: unknown;
  readonly requiredScopes: ReadonlyArray<AuthEnvironmentScope>;
  /** The first required scope the session lacks; undefined when the call is allowed. */
  readonly missingScope: AuthEnvironmentScope | undefined;
}

/**
 * The line for one WebSocket RPC decision, or null for an allowed read. Built by
 * RpcAuthorization's middleware, the chokepoint every RPC passes before its handler runs.
 */
const rpcLine = (sessionId: string, decision: RpcDecision): AccessLine | null => {
  const allowed = decision.missingScope === undefined;
  if (allowed && isReadOnly(decision.requiredScopes)) return null;
  return {
    evt: "access",
    app: "t3code",
    entry: `rpc ${decision.method}`,
    action: decision.requiredScopes.join("+"),
    decision: allowed ? "allow" : "deny",
    reason: allowed
      ? `session holds ${decision.requiredScopes.join(", ")}`
      : `missing scope ${decision.missingScope}`,
    actor: `user:${sessionId}`,
    resource: resourceOf(decision.payload),
  };
};

/** A logged call whose handler failed: by error tag only, since messages may quote input. */
const failureLine = (allowLine: AccessLine, cause: Cause.Cause<unknown>): AccessLine => {
  const error = Cause.squash(cause);
  const tag =
    typeof error === "object" && error !== null && "_tag" in error
      ? String((error as { _tag: unknown })._tag)
      : error instanceof Error
        ? error.name
        : "unknown";
  return { ...allowLine, decision: "deny", reason: `error: ${tag}` };
};

/**
 * The observer RpcAuthorization.layer takes: logs the decision, then (for logged allows) a
 * failure of the handler. Interruption is a client leaving, not a failure.
 */
export const rpcObserver =
  (sessionId: string) =>
  <A, E, R>(decision: RpcDecision, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const line = rpcLine(sessionId, decision);
    if (line === null) return effect;
    if (line.decision === "deny") return Effect.andThen(write(line), effect);
    return write(line).pipe(
      Effect.andThen(effect),
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : write(failureLine(line, cause)),
      ),
    );
  };

const PATH_WORD = /^[a-z][a-z0-9-]{0,30}$/;

/**
 * A request path as a log may show it: fixed words stay, every other segment becomes `:param`,
 * since paths carry tokens (webhooks, signed asset and voice URLs, guest shares).
 */
export const pathPattern = (pathname: string): string =>
  pathname
    .split("/")
    .map((segment) => (segment === "" || PATH_WORD.test(segment) ? segment : ":param"))
    .join("/");

/** The line for an HTTP response that turned a request away, or null for any other. */
export const httpLine = (method: string, url: string, status: number): AccessLine | null => {
  if (status !== 401 && status !== 403 && status < 500) return null;
  return {
    evt: "access",
    app: "t3code",
    entry: `http ${method} ${pathPattern(url.split("?")[0] ?? "/")}`,
    action: "http",
    decision: "deny",
    reason: status >= 500 ? `error: status ${status}` : `status ${status}`,
    actor: status === 401 ? "anon" : "user:unknown",
    resource: "environment",
  };
};

/**
 * Logs every HTTP request turned away (401, 403) or failed (5xx), whichever route answered.
 * 404 stays unlogged: signed URLs answer it for a bad signature, and so do missing files.
 */
export const layerHttpDenyLog = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      Effect.tap(httpEffect, (response) => {
        const line = httpLine(request.method, request.url, response.status);
        return line === null ? Effect.void : write(line);
      }),
    ),
  { global: true },
);
