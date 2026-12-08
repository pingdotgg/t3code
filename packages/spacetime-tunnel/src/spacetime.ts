import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Identity } from "spacetimedb";

import { DbConnection } from "./bindings/index.ts";
import type { Frame } from "./protocol.ts";

export class SpacetimeRequestError extends Schema.TaggedError<SpacetimeRequestError>()(
  "SpacetimeRequestError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `SpacetimeDB refused or failed to ${this.operation}.`;
  }
}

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

export const SpacetimeAccount = Schema.Struct({ identity: Schema.String, token: Schema.String });
export type SpacetimeAccount = typeof SpacetimeAccount.Type;
const decodeAccount = Schema.decodeUnknownEffect(SpacetimeAccount);

const request = <A, E>(
  operation: string,
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
): Effect.Effect<A, SpacetimeRequestError, HttpClient.HttpClient> =>
  Effect.mapError(effect, (cause) => new SpacetimeRequestError({ operation, cause }));

/** A new identity and the token that signs in as it. */
export const createIdentity = Effect.fn("Spacetime.createIdentity")(function* (server: string) {
  return yield* request(
    "create an identity",
    Effect.gen(function* () {
      const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
      const response = yield* client.post(`${server}/v1/identity`);
      return yield* decodeAccount(yield* response.json);
    }),
  );
});

export const databaseExists = Effect.fn("Spacetime.databaseExists")(function* (
  server: string,
  database: string,
) {
  return yield* request(
    "look up a database",
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`${server}/v1/database/${database}`);
      if (response.status === 404) return false;
      yield* HttpClientResponse.filterStatusOk(response);
      return true;
    }),
  );
});

/** Creates a database running `bundle`; the identity behind `token` becomes its owner. */
export const publishDatabase = Effect.fn("Spacetime.publishDatabase")(function* (input: {
  readonly server: string;
  readonly database: string;
  readonly token: string;
  readonly bundle: Uint8Array;
}) {
  yield* request(
    "create a database",
    Effect.gen(function* () {
      const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
      yield* client.execute(
        HttpClientRequest.put(`${input.server}/v1/database/${input.database}`).pipe(
          HttpClientRequest.setUrlParam("host_type", "Js"),
          HttpClientRequest.bearerToken(input.token),
          HttpClientRequest.bodyUint8Array(input.bundle, "application/javascript"),
        ),
      );
    }),
  );
});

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
      call(() => conn.reducers.allow({ identity: Identity.fromString(identity) })),
    disconnected: Deferred.await(dropped),
  } satisfies TunnelConnection;
});
