import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import type { HttpRequest } from "@t3tools/client-runtime/testkit/Wire";
import type * as Effect from "effect/Effect";

/** An HTTP request a route answers, with the values of its template's `:name` segments. */
export interface RoutedRequest extends HttpRequest {
  readonly params: Readonly<Record<string, string>>;
}

export type RouteReply = (request: RoutedRequest) => Effect.Effect<Response>;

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
  /**
   * Serves the paths matching `template` (`:name` matches one segment) and returns the requests it
   * got, in order. A story's `httpAnswers` for the same template replaces it.
   */
  readonly route: (template: string, reply: RouteReply) => Array<RoutedRequest>;
}
