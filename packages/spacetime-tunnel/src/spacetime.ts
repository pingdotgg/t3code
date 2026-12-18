import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Identity } from "spacetimedb";

import { DbConnection } from "./bindings/index.ts";
import type { Frame } from "./protocol.ts";

export {
  createIdentity,
  databaseExists,
  publishDatabase,
  SpacetimeAccount,
  SpacetimeRequestError,
} from "./http.ts";

export class SpacetimeTunnelConnectError extends Schema.TaggedError<SpacetimeTunnelConnectError>()(
  "SpacetimeTunnelConnectError",
  { database: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not connect to the tunnel database ${this.database}.`;
  }
}

export class SpacetimeTunnelDisconnectedError extends Schema.TaggedError<SpacetimeTunnelDisconnectedError>()(
  "SpacetimeTunnelDisconnectedError",
  { database: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Lost the connection to the tunnel database ${this.database}.`;
  }
}

export class SpacetimeTunnelSendError extends Schema.TaggedError<SpacetimeTunnelSendError>()(
  "SpacetimeTunnelSendError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "SpacetimeDB did not accept a tunnel frame.";
  }
}

export interface TunnelConnection {
  /** Frames other identities sent, in the order the database delivered them. */
  readonly frames: Stream.Stream<Frame>;
  readonly send: (frame: Frame) => Effect.Effect<void, SpacetimeTunnelSendError>;
  /** Lets `identity` connect to the tunnel; only the owner may. */
  readonly allow: (identity: string) => Effect.Effect<void, SpacetimeTunnelSendError>;
  /** Fails once the connection drops. */
  readonly disconnected: Effect.Effect<never, SpacetimeTunnelDisconnectedError>;
}

/** Connects to a tunnel database and listens for every frame this identity did not send. */
export const connect = Effect.fn("SpacetimeTunnel.connect")(function* (input: {
  readonly server: string;
  readonly database: string;
  readonly token: string;
}) {
  const frames = yield* Queue.unbounded<Frame>();
  const dropped = yield* Deferred.make<never, SpacetimeTunnelDisconnectedError>();
  const conn = yield* Effect.acquireRelease(
    Effect.callback<DbConnection, SpacetimeTunnelConnectError>((resume) => {
      const fail = (cause: unknown) =>
        resume(Effect.fail(new SpacetimeTunnelConnectError({ database: input.database, cause })));
      const conn = DbConnection.builder()
        .withUri(input.server.replace(/^http/, "ws"))
        .withDatabaseName(input.database)
        .withToken(input.token)
        .onConnect((conn, identity) => {
          conn.db.frame.onInsert((_ctx, row) => {
            Queue.offerUnsafe(frames, row);
          });
          // Without the filter every frame a side sends comes back to it, doubling its download.
          conn
            .subscriptionBuilder()
            .onApplied(() => resume(Effect.succeed(conn)))
            .onError((ctx) => fail(ctx.event))
            .subscribe(`SELECT * FROM frame WHERE sender != 0x${identity.toHexString()}`);
        })
        .onConnectError((_ctx, error) => fail(error))
        .onDisconnect((_ctx, error) => {
          Deferred.doneUnsafe(
            dropped,
            Effect.fail(
              new SpacetimeTunnelDisconnectedError({ database: input.database, cause: error }),
            ),
          );
        })
        .build();
      return Effect.sync(() => conn.disconnect());
    }),
    (conn) => Effect.sync(() => conn.disconnect()),
  );
  const call = (effect: () => Promise<void>) =>
    Effect.tryPromise({ try: effect, catch: (cause) => new SpacetimeTunnelSendError({ cause }) });
  return {
    frames: Stream.fromQueue(frames),
    send: (frame) => call(() => conn.reducers.send(frame)),
    allow: (identity) =>
      call(() =>
        conn.reducers.allow({ identity: Identity.fromString(identity), until: undefined }),
      ),
    disconnected: Deferred.await(dropped),
  } satisfies TunnelConnection;
});
