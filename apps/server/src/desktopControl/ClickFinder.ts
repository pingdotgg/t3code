import { requireSettingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { ServerSettingsService } from "../serverSettings.ts";

/** A JPEG frame of one display, as sent to the agent and to the click finder. */
export interface Frame {
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

/** Why a description could not become a point, in words for the agent. */
export class ClickFinderError extends Schema.TaggedError<ClickFinderError>()("ClickFinderError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * Holo-3.1 turns "the Send button" into a point on a screenshot. It runs behind an OpenAI-style
 * chat API (docs/internals/19_desktop-control.md); its answer is 0–1000 on each axis.
 */
export class ClickFinder extends Context.Service<
  ClickFinder,
  {
    readonly configured: Effect.Effect<boolean>;
    readonly locate: (
      frame: Frame,
      description: string,
    ) => Effect.Effect<{ readonly x: number; readonly y: number }, ClickFinderError>;
    /** Reads a frame ahead of a click so the click finds it cached. Never fails or waits long. */
    readonly prefetch: (frame: Frame) => Effect.Effect<void>;
  }
>()("t3/desktopControl/ClickFinder") {}

// H Company's grounding prompt and schema for Holo-3.1; the full schema gives cleaner JSON than
// a short one.
const SCHEMA = JSON.stringify({
  properties: {
    x: {
      description: "X coordinate as integer in [0, 1000]",
      maximum: 1000,
      minimum: 0,
      title: "X",
      type: "integer",
    },
    y: {
      description: "Y coordinate as integer in [0, 1000]",
      maximum: 1000,
      minimum: 0,
      title: "Y",
      type: "integer",
    },
  },
  required: ["x", "y"],
  title: "VisualLocalizerOutput",
  type: "object",
});
const PROMPT = `Localize an element on the GUI image according to the provided target and output a click position.\n * You must output a valid JSON following the format: ${SCHEMA}\n Your target is:\n`;

const isClickFinderError = Schema.is(ClickFinderError);

const body = (frame: Frame, target: string, prefetch: boolean) => ({
  model: "holo-3.1",
  temperature: 0,
  max_tokens: 48,
  chat_template_kwargs: { enable_thinking: false },
  ...(prefetch ? { truhub_prefetch: true } : {}),
  messages: [
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${frame.data}` } },
        { type: "text", text: PROMPT + target },
      ],
    },
  ],
});

/** Holo's x and y, even from slightly broken JSON such as `{"x":197, 48}`. */
export const parsePoint = (text: string): { x: number; y: number } | undefined => {
  const named = /"?x"?\s*[:=]\s*(\d+(?:\.\d+)?)[\s\S]*?"?y"?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(text);
  const numbers = named ? [named[1], named[2]] : (text.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 2);
  if (numbers.length < 2) return undefined;
  const [x, y] = numbers.map(Number) as [number, number];
  return x >= 0 && x <= 1000 && y >= 0 && y <= 1000 ? { x, y } : undefined;
};

const Completion = Schema.Struct({
  choices: Schema.NonEmptyArray(
    Schema.Struct({ message: Schema.Struct({ content: Schema.NullOr(Schema.String) }) }),
  ),
});
const decodeCompletion = Schema.decodeUnknownEffect(Completion);

const LOCATE_TIMEOUT = Duration.seconds(30);
const PREFETCH_TIMEOUT = Duration.seconds(15);

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const settings = yield* ServerSettingsService;

  const endpoint = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return undefined;
    const url = current.value.desktopControlClickFinderUrl.trim().replace(/\/+$/, "");
    if (url === "" || !URL.canParse(url)) return undefined;
    const key = yield* requireSettingsSecretLiteral(
      current.value.desktopControlClickFinderKey,
      current.value.secretProviders,
    ).pipe(Effect.orElseSucceed(() => ""));
    return { url: `${url}/v1/chat/completions`, key };
  });

  const post = (target: { url: string; key: string }, payload: unknown) =>
    HttpClientRequest.post(target.url).pipe(
      HttpClientRequest.acceptJson,
      target.key === "" ? (request) => request : HttpClientRequest.bearerToken(target.key),
      HttpClientRequest.bodyJsonUnsafe(payload),
      http.execute,
      // A redirect could carry the key to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  const configured = endpoint.pipe(Effect.map((target) => target !== undefined));

  const locate = Effect.fn("ClickFinder.locate")(function* (frame: Frame, description: string) {
    const target = yield* endpoint;
    if (target === undefined) {
      return yield* new ClickFinderError({
        reason:
          "Clicking by description needs a click finder, which the user sets up in The Hub Settings > Labs > Tandem. Use X Y instead.",
      });
    }
    const failed = (why: string) =>
      new ClickFinderError({ reason: `The click finder ${why}. Use X Y instead.` });
    const response = yield* post(target, body(frame, description, false)).pipe(
      Effect.timeoutOrElse({
        duration: LOCATE_TIMEOUT,
        orElse: () => Effect.fail(failed("took too long")),
      }),
      Effect.mapError((error) =>
        isClickFinderError(error) ? error : failed("could not be reached"),
      ),
    );
    if (response.status === 401 || response.status === 403) {
      return yield* failed("refused The Hub's key");
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* failed(`answered ${response.status}`);
    }
    const completion = yield* response.json.pipe(
      Effect.flatMap(decodeCompletion),
      Effect.mapError(() => failed("answered in a form The Hub does not read")),
    );
    const text = completion.choices[0].message.content ?? "";
    const point = parsePoint(text);
    if (point === undefined) return yield* failed(`gave no point (it said "${text.slice(0, 80)}")`);
    return point;
  });

  const prefetch = (frame: Frame) =>
    endpoint.pipe(
      Effect.flatMap((target) =>
        target === undefined ? Effect.void : post(target, body(frame, "", true)),
      ),
      Effect.timeout(PREFETCH_TIMEOUT),
      Effect.ignore,
    );

  return ClickFinder.of({ configured, locate, prefetch });
});

export const layer = Layer.effect(ClickFinder, make).pipe(Layer.provide(FetchHttpClient.layer));
