import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * The direct addresses where a WebSocket upgrade with a DPoP header has opened. There a connect
 * asks for a ticket only if the next such upgrade fails. By default they last as long as the app.
 */
export const HeaderAddressStore = Context.Reference<{
  readonly load: Effect.Effect<ReadonlyArray<string>>;
  readonly set: (
    environmentId: EnvironmentId,
    httpBaseUrl: string,
    opens: boolean,
  ) => Effect.Effect<void>;
}>("@t3tools/client-runtime/connection/headerAddressStore/HeaderAddressStore", {
  defaultValue: () => ({ load: Effect.succeed([]), set: () => Effect.void }),
});
