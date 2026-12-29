import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";

import { signedRequestHeader } from "./account.ts";

const REQUEST_TIMEOUT = Duration.seconds(15);
const encoder = new TextEncoder();

/**
 * A signed request that did not succeed. `status` is set only when a server answered; `code` is
 * the relay's own. `cause` is only the kind of the original error, which itself can hold the
 * signed header or a credential from the answer.
 */
export class TeamRelayRequestError extends Schema.TaggedError<TeamRelayRequestError>()(
  "TeamRelayRequestError",
  {
    reason: Schema.Literals(["network", "timeout", "refused", "invalid-response"]),
    status: Schema.optionalKey(Schema.Number),
    code: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.String),
  },
) {
  override get message() {
    return `Team Relay request failed: ${this.reason}${this.status === undefined ? "" : ` (${this.status})`}.`;
  }
}

/** The relay no longer accepts this phone's key; nothing but signing in again can fix it. */
export const isInactiveKeyError = (error: TeamRelayRequestError) => error.code === "KEY_INACTIVE";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const ErrorBody = Schema.Struct({ code: Schema.optionalKey(Schema.String) });

/** Sends one NIP-98 signed request and decodes its JSON answer. */
export const signedJsonRequest = Effect.fn("teamRelayAccount.request")(function* <A>(input: {
  readonly secretKey: string;
  readonly method: "GET" | "POST" | "DELETE";
  readonly url: string;
  readonly payload?: unknown;
  readonly contentType?: string;
  readonly response: Schema.Codec<A, unknown>;
}) {
  const client = yield* HttpClient.HttpClient;
  const body =
    input.payload === undefined
      ? undefined
      : encoder.encode(yield* Effect.orDie(encodeJson(input.payload)));
  const authorization = yield* signedRequestHeader({
    secretKey: input.secretKey,
    url: input.url,
    method: input.method,
    ...(body ? { body } : {}),
  });
  const base = HttpClientRequest.make(input.method)(input.url).pipe(
    HttpClientRequest.setHeaders({ authorization, accept: "application/json" }),
  );
  const request = body
    ? HttpClientRequest.bodyUint8Array(base, body, input.contentType ?? "application/json")
    : base;
  return yield* Effect.gen(function* () {
    const response = yield* client
      .execute(request)
      .pipe(
        Effect.mapError(
          (error) => new TeamRelayRequestError({ reason: "network", cause: error._tag }),
        ),
      );
    const status = response.status;
    if (status < 200 || status >= 300) {
      const failure = yield* response.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ErrorBody)),
        Effect.orElseSucceed((): typeof ErrorBody.Type => ({})),
      );
      return yield* new TeamRelayRequestError({
        reason: "refused",
        status,
        ...(failure.code ? { code: failure.code } : {}),
      });
    }
    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(input.response)),
      Effect.mapError(
        (error) =>
          new TeamRelayRequestError({ reason: "invalid-response", status, cause: error._tag }),
      ),
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () => Effect.fail(new TeamRelayRequestError({ reason: "timeout" })),
    }),
  );
});
