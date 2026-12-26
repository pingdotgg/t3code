import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import type { HttpRequest } from "@t3tools/client-runtime/testkit/Wire";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";

/** An HTTP request a route answers, with the values of its template's `:name` segments. */
export interface RoutedRequest extends HttpRequest {
  readonly params: Readonly<Record<string, string>>;
}

declare const FakeReplyBrand: unique symbol;

/**
 * What a route answers. Only `json`, `raw` and `serve` make one, so a JSON body is always encoded
 * by the contract's schema and a body of the wrong shape fails to compile.
 */
export type FakeReply = Response & { readonly [FakeReplyBrand]: true };

export type RouteReply = (request: RoutedRequest) => Effect.Effect<FakeReply>;

/** `value` as `schema` encodes it, as the server's contract sends it. */
export const json = <S extends Schema.Top>(
  schema: S,
  value: S["Type"],
  init?: ResponseInit,
): FakeReply =>
  Response.json(
    Schema.encodeSync(schema as unknown as Schema.Codec<unknown, unknown>)(value),
    init,
  ) as FakeReply;

/** A reply without a JSON body: a bare status, bytes, or an event stream. */
export const raw = (body: BodyInit | null, init?: ResponseInit): FakeReply =>
  new Response(body, init) as FakeReply;

/** The environment's HTTP endpoints by group, as the client calls them. */
export const endpoints = EnvironmentHttpApi.groups;

/** What every area of a fake server shares: its host, its routes, and its record of misses. */
export interface ServerContext {
  readonly host: FakeHost;
  /** Prefixes the ids this server mints, so pages a story reopens never see an id twice. */
  readonly idPrefix: string;
  /**
   * Records a default that refused because the story never gave it the data, such as an unknown
   * thread. The story fails unless it asserts the miss by draining `FakeServer.misses`.
   */
  readonly miss: (what: string) => void;
  /** Serves the paths matching `template` (`:name` matches one segment); returns the requests it got. */
  readonly route: (template: string, reply: RouteReply) => Array<RoutedRequest>;
}

/**
 * Serves a contract endpoint at its own path. A value the reply gives is encoded by the endpoint's
 * success schema; a `FakeReply` (a failure status, say) goes as it is.
 */
export const serve = <
  E extends HttpApiEndpoint.Constraint & {
    readonly path: string;
    readonly success: ReadonlySet<Schema.Top>;
  },
>(
  ctx: ServerContext,
  endpoint: E,
  reply: (request: RoutedRequest) => Effect.Effect<HttpApiEndpoint.Success<E>["Type"] | FakeReply>,
): Array<RoutedRequest> => {
  const [success] = endpoint.success;
  return ctx.route(endpoint.path, (request) =>
    Effect.map(reply(request), (value) =>
      value instanceof Response
        ? (value as FakeReply)
        : // A void success answers with no body, as the server's does.
          value === undefined
          ? raw(null, { status: 204 })
          : json(success ?? Schema.Unknown, value),
    ),
  );
};
