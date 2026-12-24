import type { ClientErrorSource } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export interface ClientError {
  readonly source: ClientErrorSource;
  readonly error: unknown;
}

/** The errors this window did not catch, as apps/web's startClientErrorReporting hears them. */
export class ClientErrors extends Context.Service<
  ClientErrors,
  { readonly errors: Stream.Stream<ClientError> }
>()("@t3tools/web-effect/services/ClientErrors") {}

/** The window's uncaught errors and unhandled rejections. */
export const layerBrowser = Layer.succeed(
  ClientErrors,
  ClientErrors.of({
    errors: Stream.callback<ClientError>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (typeof window === "undefined") return () => {};
          const onError = (event: ErrorEvent) =>
            Queue.offerUnsafe(queue, { source: "window.error", error: event.error });
          const onRejection = (event: PromiseRejectionEvent) =>
            Queue.offerUnsafe(queue, { source: "window.unhandledrejection", error: event.reason });
          window.addEventListener("error", onError);
          window.addEventListener("unhandledrejection", onRejection);
          return () => {
            window.removeEventListener("error", onError);
            window.removeEventListener("unhandledrejection", onRejection);
          };
        }),
        (stop) => Effect.sync(stop),
      ),
    ),
  }),
);
