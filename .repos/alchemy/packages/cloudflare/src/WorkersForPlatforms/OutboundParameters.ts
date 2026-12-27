import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import { WorkerExecutionContext } from "../Workers/WorkerRuntime.ts";

/**
 * The values the dispatcher passed an outbound Worker for the current
 * dispatch: the `outbound` of its
 * `get(name, args, { outbound: { … } })`, declared by the `parameters` of
 * `Cloudflare.WorkersForPlatforms.Get`.
 *
 * The values belong to one dispatch, so read them inside a handler, once per
 * request. One instance of the outbound Worker serves many dispatches, and
 * `WorkerEnvironment` keeps the values of an earlier one. `P` is the type
 * both Workers share: the one given to `Get<P>`.
 *
 * @example
 * ```typescript
 * // src/params.ts
 * export type OutboundParams = { tenant: string };
 *
 * // src/egress.ts
 * export default class Egress extends Cloudflare.Worker<Egress>()(
 *   "Egress",
 *   { main: import.meta.filename },
 *   Effect.gen(function* () {
 *     return {
 *       fetch: Effect.gen(function* () {
 *         const request = yield* HttpServerRequest;
 *         const { tenant } = yield* Cloudflare.WorkersForPlatforms.OutboundParameters<OutboundParams>();
 *         return HttpServerResponse.text(`${tenant} asked for ${request.url}`);
 *       }),
 *     };
 *   }),
 * ) {}
 * ```
 *
 * @see https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/
 */
export const OutboundParameters = <P extends object>(): Effect.Effect<
  Readonly<P>,
  never,
  RuntimeContext
> =>
  WorkerExecutionContext.pipe(
    Effect.flatMap((context) => context.env),
    Effect.map((env) => env as Readonly<P>),
  );
