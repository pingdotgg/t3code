import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import type { Frame } from "./protocol.ts";

/** SpacetimeDB's HTTP API, for callers that never subscribe and so need no client SDK. */

export class SpacetimeRequestError extends Schema.TaggedError<SpacetimeRequestError>()(
  "SpacetimeRequestError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `SpacetimeDB refused or failed to ${this.operation}.`;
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

/** Deletes a database the identity behind `token` owns; a missing one counts as deleted. */
export const deleteDatabase = Effect.fn("Spacetime.deleteDatabase")(function* (input: {
  readonly server: string;
  readonly database: string;
  readonly token: string;
}) {
  yield* request(
    "delete a database",
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        HttpClientRequest.delete(`${input.server}/v1/database/${input.database}`).pipe(
          HttpClientRequest.bearerToken(input.token),
        ),
      );
      if (response.status !== 404) yield* HttpClientResponse.filterStatusOk(response);
    }),
  );
});

const callReducer = (
  input: { readonly server: string; readonly database: string; readonly token: string },
  reducer: string,
  args: ReadonlyArray<unknown>,
) =>
  request(
    `call ${reducer}`,
    Effect.gen(function* () {
      const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
      yield* client.execute(
        HttpClientRequest.post(
          `${input.server}/v1/database/${input.database}/call/${reducer}`,
        ).pipe(HttpClientRequest.bearerToken(input.token), HttpClientRequest.bodyJsonUnsafe(args)),
      );
    }),
  );

// SATS-JSON writes an identity as a one-field product, an option as a sum, a timestamp as a
// one-field product of microseconds, and bytes as hex.
const identityJson = (identity: string) => [identity.startsWith("0x") ? identity : `0x${identity}`];

/** Lets `identity` into a tunnel database, for good or until `until`. Only its owner may. */
export const allow = (
  input: { readonly server: string; readonly database: string; readonly token: string },
  identity: string,
  untilEpochMillis?: number,
) =>
  callReducer(input, "allow", [
    identityJson(identity),
    untilEpochMillis === undefined ? { none: [] } : { some: [untilEpochMillis * 1000] },
  ]);

/** Sends one frame. JSON carries the stream number, so it must stay below 2^53. */
export const send = (
  input: { readonly server: string; readonly database: string; readonly token: string },
  frame: Frame,
) =>
  callReducer(input, "send", [
    Number(frame.stream),
    frame.seq,
    frame.kind,
    frame.meta,
    Hex.encode(frame.data),
  ]);
