import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as Kev from "./Kev.ts";
import * as KevBinding from "./KevBinding.ts";

export type DecisionQuestion =
  | { readonly key: string; readonly type: "noul"; readonly prompt: string }
  | {
      readonly key: string;
      readonly type: "choice";
      readonly prompt: string;
      /** Each option the model may pick, with what it means. */
      readonly choices: Readonly<Record<string, string>>;
    }
  | {
      readonly key: string;
      readonly type: "score";
      readonly prompt: string;
      /** The scale's anchors, lowest first. */
      readonly criteria: ReadonlyArray<string>;
    };

export interface DecideInput {
  /** What the model judges; an object is sent as its JSON text. */
  readonly state: string | Readonly<Record<string, unknown>>;
  readonly questions: ReadonlyArray<DecisionQuestion>;
  /** The `X-Kev-Bot` label TruSphere logs and rate-limits this caller under. */
  readonly label: string;
}

export interface DecideResult {
  readonly answers: Readonly<Record<string, Kev.KevAnswer>>;
  /** The HTTP round trip to TruSphere: its checks, OpenRouter and the model. */
  readonly requestMs: number;
  /** `requestMs` plus reading the binding and signing. */
  readonly totalMs: number;
  readonly usage?: { readonly inputTokens?: number; readonly cost?: number };
  readonly truncated?: boolean;
}

export class DecisionEngineError extends Schema.TaggedError<DecisionEngineError>()(
  "DecisionEngineError",
  {
    /** TruSphere's `KEV_*` code, or this server's own: NO_TRUSPHERE, SIGNED_OUT, NO_BINDING, … */
    code: Schema.String,
    message: Schema.String,
    status: Schema.optional(Schema.Int),
    retryAfterSeconds: Schema.optional(Schema.Finite),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** Asks TruSphere's decision engine questions about a state, as this server's bound person. */
export class DecisionEngine extends Context.Service<
  DecisionEngine,
  { readonly decide: (input: DecideInput) => Effect.Effect<DecideResult, DecisionEngineError> }
>()("t3/bots/DecisionEngine") {}

const SIGN_IN =
  "Ask the user to sign in to TruSphere under Settings → Ping in The Hub, then try again.";

/** What each TruSphere code means for the caller; codes and reasons only, never the body. */
const KNOWN_CODES: Readonly<Record<string, string>> = {
  KEV_DISABLED: "The decision engine is turned off for this account in TruSphere.",
  KEV_NOT_CONFIGURED: "TruSphere has no decision model set up.",
  KEV_UNAVAILABLE: "The decision model is unavailable right now. Try again shortly.",
  KEV_TIMEOUT: "The decision model did not answer in time.",
  KEV_UPSTREAM_ERROR: "TruSphere could not use the decision model.",
  KEV_RATE_LIMITED: "Too many decision requests. Wait before asking again.",
  KEV_INVALID_REQUEST: "TruSphere or the model rejected the questions or state.",
  KEV_BODY_TOO_LARGE: "The state and questions are over TruSphere's 64 KiB limit.",
};

const stageMessages: Record<Kev.KevError["stage"], [code: string, message: string]> = {
  url: ["NO_TRUSPHERE", "TruSphere's URL is not usable."],
  unreachable: ["UNREACHABLE", "TruSphere could not be reached."],
  timeout: ["TIMEOUT", "TruSphere did not answer in time."],
  decode: ["BAD_REPLY", "TruSphere's answer was not a decision reply."],
  status: ["HTTP_ERROR", "TruSphere refused the request."],
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const toKevQuestion = (question: DecisionQuestion): Kev.KevQuestion => {
  switch (question.type) {
    case "noul":
      return { type: "noul", instructions: question.prompt };
    case "choice":
      return { type: "choice", instructions: question.prompt, criteria: question.choices };
    case "score":
      return { type: "score", instructions: question.prompt, criteria: question.criteria };
  }
};

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const binding = yield* KevBinding.KevBinding;
  const kev = yield* Kev.Kev;

  const fail = (code: string, message: string, extra?: Partial<DecisionEngineError>) =>
    Effect.fail(new DecisionEngineError({ code, message, ...extra }));

  const decide: DecisionEngine["Service"]["decide"] = Effect.fn("DecisionEngine.decide")(
    function* (input) {
      const startedAt = yield* Clock.currentTimeMillis;
      const current = yield* settings.getSettings.pipe(Effect.option);
      const endpoint = Option.isSome(current)
        ? KevBinding.truSphereKevEndpoint(current.value.teamRelayTruSphereUrl)
        : null;
      if (Option.isNone(current) || endpoint === null) {
        return yield* fail(
          "NO_TRUSPHERE",
          "No TruSphere URL is set on this server, so the decision engine cannot be reached.",
        );
      }
      const body = Kev.encodeSystemOne({
        model: current.value.kevModel,
        state:
          typeof input.state === "string"
            ? input.state
            : yield* encodeJson(input.state).pipe(
                Effect.mapError(
                  (cause) =>
                    new DecisionEngineError({
                      code: "INVALID_STATE",
                      message: "`state` could not be written as JSON.",
                      cause,
                    }),
                ),
              ),
        questions: Object.fromEntries(input.questions.map((q) => [q.key, toKevQuestion(q)])),
      });
      const headers = yield* binding.authorize({ endpoint, body, bot: input.label });
      if (Option.isNone(headers)) {
        const status = yield* binding.status;
        return yield* status.state === "not-bound"
          ? fail("SIGNED_OUT", `This server is not signed in to TruSphere. ${SIGN_IN}`)
          : fail(
              "NO_BINDING",
              `This server's TruSphere binding can't be used (${status.state}). ${SIGN_IN}`,
            );
      }
      const sentAt = yield* Clock.currentTimeMillis;
      const response = yield* kev
        .systemOne({ endpoint, headers: headers.value, body })
        .pipe(Effect.result);
      const doneAt = yield* Clock.currentTimeMillis;
      if (response._tag === "Failure") {
        const { code, status, retryAfterSeconds, stage } = response.failure;
        const extra = {
          ...(status === undefined ? {} : { status }),
          ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        };
        if (code !== undefined && KevBinding.DEAD_BINDING_CODES.has(code)) {
          yield* binding.forget(headers.value, code);
          return yield* fail(
            "SIGNED_OUT",
            `TruSphere no longer accepts this server's binding (${code}). ${SIGN_IN}`,
            extra,
          );
        }
        if (code !== undefined) {
          return yield* fail(
            code,
            KNOWN_CODES[code] ?? `TruSphere refused the request (${code}).`,
            extra,
          );
        }
        const [ownCode, message] = stageMessages[stage];
        return yield* fail(
          ownCode,
          status === undefined ? message : `${message} (HTTP ${status})`,
          extra,
        );
      }
      const { answers, usage, truncated } = response.success;
      return {
        answers,
        requestMs: doneAt - sentAt,
        totalMs: doneAt - startedAt,
        ...(usage === undefined
          ? {}
          : {
              usage: {
                ...(usage.input_tokens === undefined ? {} : { inputTokens: usage.input_tokens }),
                ...(usage.cost === undefined ? {} : { cost: usage.cost }),
              },
            }),
        ...(truncated === undefined ? {} : { truncated }),
      };
    },
  );

  return DecisionEngine.of({ decide });
});

export const layer = Layer.effect(DecisionEngine, make);
