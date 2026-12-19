import type * as cf from "@cloudflare/workers-types";
import {
  asEffectOrStream,
  decodeRpcResult,
  makeRpcErrorReviver,
  RpcCallError,
  type RpcErrorClass,
} from "alchemy/Rpc";
import { isYieldableEffect } from "alchemy/Util/effect";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { fromCloudflareFetcher } from "../Fetcher.ts";
import { withRpcTraceContext } from "./internal/RpcTraceContext.ts";
import { isPlaceholderReset } from "./Placeholder.ts";

// The transport-agnostic RPC wire protocol (envelopes, error types, stream
// encode/decode, `asEffectOrStream`, and the plain-`fetch` client/server) now
// lives in `src/Rpc.ts` so non-Cloudflare runtimes (e.g. Containers) can reuse
// it. Re-export it here so existing `Cloudflare.*` consumers keep working.
export * from "alchemy/Rpc";

/**
 * Wrap a Cloudflare service-binding stub (or an `Effect` that resolves
 * to one — useful when the stub depends on a service like
 * `WorkerEnvironment` that's only available at *exec* phase) into an
 * Effect-typed RPC client.
 *
 * `Service.fetch`/`Service.connect` are passed through eagerly when the
 * stub is already resolved; everything else is treated as an RPC method
 * whose dispatch is deferred until call time, so the user effect runs in
 * the right runtime layer (which is what `bindWorker` actually wants —
 * its methods are called at exec, even though it's *defined* at init).
 */
export const makeRpcStub = <Shape>(
  stubSource: unknown,
  options?: {
    /**
     * Declared error classes (see {@link RpcErrorClass}): failed method
     * results whose `_tag` matches one are reconstructed as real class
     * instances instead of the plain objects RPC serialization produces.
     */
    readonly errors?: ReadonlyArray<RpcErrorClass> | undefined;
    /**
     * Append the caller's trace context to every call's arguments. Only for
     * a callee known to strip it again — a Durable Object class bridged by
     * the same bundle; anything else would get an extra argument.
     */
    readonly traceContext?: boolean | undefined;
    /**
     * A new stub for the same target. A stub whose call an object aborted is
     * broken: every later call on it fails at once with the same error,
     * without reaching the object. So a call answered by a placeholder object
     * is tried again on a new stub, which reaches the object as constructed
     * from the deployed code.
     */
    readonly renew?: (() => unknown) | undefined;
  },
): Shape => {
  const isLazy = isYieldableEffect(stubSource);
  /** The stub calls go to: replaced when a placeholder object broke it. */
  let current = stubSource;
  const eagerFetcher = isLazy ? undefined : fromCloudflareFetcher(stubSource as cf.Fetcher);
  const proxyTarget: object = eagerFetcher ?? {};
  const revive = makeRpcErrorReviver(options?.errors);

  return new Proxy(proxyTarget, {
    get: (target: any, prop) => {
      if (!isLazy && prop in target) return target[prop];
      if (typeof prop !== "string" && typeof prop !== "symbol") {
        return target[prop];
      }
      return (...args: any[]) =>
        asEffectOrStream(
          Effect.gen(function* () {
            // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- untyped lazy stub source
            if (isLazy) current = yield* stubSource as Effect.Effect<any>;
            // The callee parents its spans on the caller's, like `traceparent`
            // does for a `fetch` into the object.
            const callArgs = options?.traceContext ? yield* withRpcTraceContext(args) : args;
            return yield* Effect.tryPromise({
              try: () => (current as any)[prop](...callArgs),
              catch: (cause) => new RpcCallError({ method: String(prop), cause }),
            }).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (options?.renew !== undefined && isPlaceholderReset(error.cause))
                    current = options.renew();
                }),
              ),
              // Right after a deploy, an object can still start on the
              // placeholder script, which runs none of the real code and
              // resets itself so the next call gets the deployed code. The
              // new code can take a while to reach every edge: over 35s on a
              // busy account, so the retries span about 90s.
              Effect.retry({
                while: (error) => isPlaceholderReset(error.cause),
                schedule: Schedule.min([
                  Schedule.exponential("200 millis"),
                  Schedule.spaced("2 seconds"),
                ]),
                times: 45,
              }),
              Effect.flatMap((value) => decodeRpcResult(value, revive)),
            );
          }),
        );
    },
  }) as Shape;
};

export { bindEffectRpc } from "alchemy/Workers/EffectRpc";
