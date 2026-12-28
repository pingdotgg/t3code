import { holdPresence } from "@t3tools/shared/relayPresence";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { readRelayConnection } from "../cloud/config.ts";
import * as NodeWebSocketConstructor from "../nodeWebSocketConstructor.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * Keeps a socket to T3 Connect open while this environment is linked, so the account's devices hear
 * when it comes and goes. They still connect without it.
 */
export const layer = Layer.effectDiscard(
  Effect.suspend(() => {
    let triedCredential: string | undefined;
    return forkParked(
      holdPresence({
        target: Effect.map(readRelayConnection, (connection) => {
          triedCredential = connection?.environmentCredential;
          return connection === null
            ? null
            : {
                relayUrl: connection.url,
                headers: { authorization: `Bearer ${connection.environmentCredential}` },
              };
        }),
        onOpen: Effect.logDebug("Connected to T3 Connect presence"),
        onMessage: () => Effect.void,
        onClose: Effect.void,
        // A new link must not wait out the delay that the old one's refusals built up.
        tryNow: Effect.sleep("1 minute").pipe(
          Effect.andThen(readRelayConnection),
          Effect.repeat({
            until: (connection) => connection?.environmentCredential !== triedCredential,
          }),
          Effect.asVoid,
        ),
      }).pipe(Effect.provide(NodeWebSocketConstructor.layer)),
    );
  }),
);
