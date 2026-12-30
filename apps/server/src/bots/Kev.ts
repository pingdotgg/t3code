import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

/** Long enough for a warm Kev-4B on a laptop; a cold or stuck server costs one sweep this much. */
const KEV_TIMEOUT = Duration.seconds(10);

const Probability = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** The decision model's own confidence in an answer, when it gives one. */
const Confidence = Schema.optionalKey(Probability);

const KevAnswer = Schema.Union([
  Schema.Struct({ type: Schema.Literal("noul"), noul: Probability, confidence: Confidence }),
  Schema.Struct({ type: Schema.Literal("score"), score: Schema.Finite, confidence: Confidence }),
  Schema.Struct({ type: Schema.Literal("choice"), choice: Schema.String, confidence: Confidence }),
  /** The decision model declined this one question; the others still count. */
  Schema.Struct({ type: Schema.Literal("refusal") }),
]);
export type KevAnswer = typeof KevAnswer.Type;

const KevResponse = Schema.Struct({
  answers: Schema.Record(Schema.String, KevAnswer),
  /** OpenRouter's Decisions API, which TruSphere passes on unchanged, adds these. */
  truncated: Schema.optionalKey(Schema.Boolean),
  usage: Schema.optionalKey(
    Schema.Struct({
      input_tokens: Schema.optionalKey(Schema.Finite),
      cost: Schema.optionalKey(Schema.Finite),
    }),
  ),
});
export type KevResponse = typeof KevResponse.Type;

const decodeResponse = Schema.decodeUnknownEffect(KevResponse);

export type KevQuestion =
  | { readonly type: "noul"; readonly instructions: string }
  | {
      readonly type: "score";
      readonly instructions: string;
      readonly criteria: ReadonlyArray<string>;
    }
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    };

export class KevError extends Schema.TaggedError<KevError>()("KevError", {
  /** Where the call failed: the gate audits it as the reason it let the bot through. */
  stage: Schema.Literals(["url", "unreachable", "status", "timeout", "decode"]),
  status: Schema.optional(Schema.Int),
  /** TruSphere's error code and reason, fixed tokens such as `KEV_RATE_LIMITED`. */
  code: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  /** Seconds from `Retry-After`, when the answer had one. */
  retryAfterSeconds: Schema.optional(Schema.Finite),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.status === undefined
      ? `The Kev request failed (${this.stage}).`
      : `The Kev server answered with HTTP ${this.status}.`;
  }
}

/** A client for a Kev decision server's System One API (https://github.com/jaredpalmer/kev). */
export class Kev extends Context.Service<
  Kev,
  {
    /**
     * Sends one System One request, as encoded by `encodeSystemOne`, and decodes the answer;
     * never retries. `body` goes out byte for byte, so a signature over it holds.
     */
    readonly systemOne: (input: {
      /** The full System One URL. */
      readonly endpoint: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: Uint8Array;
    }) => Effect.Effect<KevResponse, KevError>;
  }
>()("t3/bots/Kev") {}

/** The exact bytes of a System One request. */
export const encodeSystemOne = (input: {
  readonly model: string;
  readonly state: string;
  readonly questions: Readonly<Record<string, KevQuestion>>;
}) =>
  new TextEncoder().encode(
    JSON.stringify({ state: input.state, model: input.model, questions: input.questions }),
  );

/** The System One endpoint of a Kev server at `base`, as `kev.serve` serves it. */
export const kevServerEndpoint = (base: string) =>
  `${base.trim().replace(/\/+$/u, "")}/v1/systemone`;

const checkedUrl = (endpoint: string) =>
  Effect.try({
    try: () => {
      const url = new URL(endpoint);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http");
      return url.toString();
    },
    catch: (cause) => new KevError({ stage: "url", cause }),
  });

/** TruSphere's error envelope; `code` and `reason` are fixed tokens, safe to log and audit. */
const ErrorEnvelope = Schema.Struct({
  success: Schema.Literal(false),
  code: Schema.String.check(Schema.isPattern(/^KEV_[A-Z_]{1,40}$/u)),
  reason: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z_]{1,32}$/u))),
});
const decodeErrorEnvelope = Schema.decodeUnknownOption(ErrorEnvelope);

/** `Retry-After` as seconds: delta seconds or an HTTP date. */
const retryAfterSeconds = (header: string | undefined, nowMillis: number) => {
  if (header === undefined) return undefined;
  if (/^\d{1,7}$/u.test(header.trim())) return Number(header.trim());
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, (at - nowMillis) / 1000);
};

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;

  const systemOne: Kev["Service"]["systemOne"] = Effect.fn("Kev.systemOne")(function* (input) {
    const endpoint = yield* checkedUrl(input.endpoint);
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeaders(input.headers),
      HttpClientRequest.bodyUint8Array(input.body, "application/json"),
    );
    const body = yield* http.execute(request).pipe(
      Effect.mapError((cause) => new KevError({ stage: "unreachable", cause })),
      Effect.flatMap((response) =>
        response.status >= 200 && response.status < 300
          ? response.json.pipe(Effect.mapError((cause) => new KevError({ stage: "decode", cause })))
          : Effect.gen(function* () {
              const envelope = decodeErrorEnvelope(
                yield* response.json.pipe(Effect.orElseSucceed(() => null)),
              );
              const retryAfter = retryAfterSeconds(
                response.headers["retry-after"],
                yield* Clock.currentTimeMillis,
              );
              return yield* new KevError({
                stage: "status",
                status: response.status,
                ...(Option.isSome(envelope)
                  ? {
                      code: envelope.value.code,
                      ...(envelope.value.reason === undefined
                        ? {}
                        : { reason: envelope.value.reason }),
                    }
                  : {}),
                ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
              });
            }),
      ),
      // A redirect could carry the credentials to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeoutOrElse({
        duration: KEV_TIMEOUT,
        orElse: () => Effect.fail(new KevError({ stage: "timeout" })),
      }),
    );
    return yield* decodeResponse(body).pipe(
      Effect.mapError((cause) => new KevError({ stage: "decode", cause })),
    );
  });

  return Kev.of({ systemOne });
});

export const layer = Layer.effect(Kev, make);
