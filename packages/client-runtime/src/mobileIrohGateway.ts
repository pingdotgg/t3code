import { parseIrohUrl } from "@t3tools/shared/irohUrl";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";

import { irohUnavailableError, openIroh } from "./connection/errors.ts";
import { ConnectionBlockedError, ConnectionTransientError } from "./connection/model.ts";
import { translatableDetail } from "./errors/translatable.ts";

export interface NativeIroh {
  start(endpointId: string, relayUrl: string, relayUrls: string[]): Promise<number>;
  networkChange(): Promise<void>;
  stop(endpointId: string): Promise<void>;
}

/**
 * The phone apps' `IrohGateway`, over the native forwarder they share. `localHost` is the address
 * that forwarder listens on.
 */
export function makeMobileIrohGateway(native: NativeIroh | null, localHost: string) {
  if (!native) return null;
  const invalidAddress = () =>
    new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("That iroh address is not valid.")),
    });
  return {
    /** Call once per change from one place. Nothing waits for it, since a bind can hold it up. */
    networkChange: () => void native.networkChange().catch(() => undefined),
    resolve: Effect.fn("mobile.iroh.resolve")(function* (url: string) {
      const address = parseIrohUrl(url);
      if (!address) return yield* invalidAddress();
      // Native start checks the existing listener by endpoint id on every resolve. Never cache a port.
      const port = yield* openIroh(() =>
        native.start(address.endpointId, address.relayUrl ?? "", []),
      ).pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              new ConnectionTransientError({
                reason: "timeout",
                ...translatableDetail(msg("Opening an iroh connection timed out.")),
              }),
            ),
        }),
      );
      // Zero is reserved for a well-formed hex id that the native key parser rejected.
      if (port === 0) return yield* invalidAddress();
      // -1 means this device has no native library.
      if (!Number.isInteger(port) || port < 1 || port > 65535) return yield* irohUnavailableError();
      return {
        httpBaseUrl: `http://${localHost}:${port}/`,
        wsBaseUrl: `ws://${localHost}:${port}/`,
      };
    }),
  };
}
