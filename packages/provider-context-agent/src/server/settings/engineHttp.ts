/**
 * One request to the context-agent app's HTTP API and the reading of its answer, shared by the
 * account and settings relays. Each relay names its own errors.
 *
 * @module provider-context-agent/server/settings/engineHttp
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

import { engineRefusalMessage } from "../engineRefusals.ts";
import { REQUEST_TIMEOUT } from "../status.ts";

export interface EngineAnswer {
  readonly status: number;
  readonly body: string;
}

/** What a relay fails with when the app is silent or refuses. */
export interface EngineFailures<E> {
  readonly unreachable: () => E;
  /** `message` is the user's words for the refusal. */
  readonly refused: (message: string) => E;
}

/** Sends one request; a silent app is `unreachable`. No request detail is kept. */
export const sendToEngine = <E>(
  httpClient: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  failures: EngineFailures<E>,
): Effect.Effect<EngineAnswer, E> =>
  Effect.scoped(
    httpClient
      .execute(request)
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body): EngineAnswer => ({ status: response.status, body })),
        ),
      ),
  ).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.catchCause(() => Effect.fail(failures.unreachable())),
  );

/** A 200 answer read with `schema`; any other status is the app's refusal. */
export const readEngineAnswer =
  <S extends Schema.Top & { readonly DecodingServices: never }, E>(
    schema: S,
    failures: EngineFailures<E>,
  ) =>
  (answer: EngineAnswer): Effect.Effect<S["Type"], E> =>
    answer.status === 200
      ? Effect.fromOption(Schema.decodeOption(Schema.fromJsonString(schema))(answer.body), () =>
          failures.refused("The context-agent app's answer was unreadable."),
        )
      : Effect.fail(failures.refused(engineRefusalMessage(answer.body)));

/** A 200 answer, whatever it says; any other status is the app's refusal. */
export const acceptEngineAnswer =
  <E>(failures: EngineFailures<E>) =>
  (answer: EngineAnswer): Effect.Effect<void, E> =>
    answer.status === 200
      ? Effect.void
      : Effect.fail(failures.refused(engineRefusalMessage(answer.body)));
