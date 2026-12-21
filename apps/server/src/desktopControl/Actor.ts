import type { DesktopStep } from "@t3tools/contracts";
import { extractJsonObject } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerSettingsService } from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import type { Frame } from "./ClickFinder.ts";

/** Why the actor could not answer, in words for the planner. */
export class ActorError extends Schema.TaggedError<ActorError>()("ActorError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

export type Located =
  | {
      readonly kind: "found";
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: "escalate";
      readonly reason: "not-found" | "ambiguous";
      readonly detail: string;
    };

export interface Checked {
  readonly met: boolean;
  readonly observed: string;
}

/**
 * Tandem's actor: a vision model that answers one question about one frame. It never plans and
 * never sees the conversation (docs/internals/20_tandem-planner-actor.md).
 */
export class Actor extends Context.Service<
  Actor,
  {
    readonly configured: Effect.Effect<boolean>;
    readonly locate: (frame: Frame, step: DesktopStep) => Effect.Effect<Located, ActorError>;
    readonly check: (frame: Frame, expect: string) => Effect.Effect<Checked, ActorError>;
  }
>()("t3/desktopControl/Actor") {}

const stepWords = (step: DesktopStep) =>
  [
    `action: ${step.action}`,
    step.target === undefined ? undefined : `target: ${step.target}`,
    step.text === undefined ? undefined : `text: ${JSON.stringify(step.text)}`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

export const locatePrompt = (frame: Frame, step: DesktopStep) =>
  `You are the eyes of a desktop assistant. The image is a screenshot of one Mac display, ${frame.width}x${frame.height} pixels. Another model planned this step:

${stepWords(step)}

Find the target on the screenshot. Reply with only one JSON object, no prose:
- found: {"found": true, "x": <int>, "y": <int>} where x and y are the pixel to click in this ${frame.width}x${frame.height} image. Give your best guess when you are not sure.
- not found: {"found": false, "reason": "not-found" | "ambiguous", "detail": "<one short sentence>"}, with ambiguous when more than one thing matches and the target does not say which.`;

export const checkPrompt = (frame: Frame, expect: string) =>
  `The image is a screenshot of one Mac display, ${frame.width}x${frame.height} pixels. Does it show this?

${expect}

Reply with only one JSON object, no prose: {"met": <bool>, "observed": "<one short sentence on what the screen shows about it>"}`;

const LocateReply = Schema.Struct({
  found: Schema.Boolean,
  x: Schema.optional(Schema.Number),
  y: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});
const CheckReply = Schema.Struct({ met: Schema.Boolean, observed: Schema.String });

const decodeLocate = Schema.decodeEffect(Schema.fromJsonString(LocateReply));
const decodeCheck = Schema.decodeEffect(Schema.fromJsonString(CheckReply));
const ASK_TIMEOUT = Duration.seconds(30);
const unreadable = (text: string) => () =>
  new ActorError({
    reason: `The actor model answered in a form Tandem does not read ("${text.slice(0, 80)}").`,
  });

/** The actor's reply as a point in the frame, or a reason to hand back. */
export const readLocate = (frame: Frame, reply: typeof LocateReply.Type): Located => {
  if (!reply.found || reply.x === undefined || reply.y === undefined) {
    return {
      kind: "escalate",
      reason: reply.reason === "ambiguous" ? "ambiguous" : "not-found",
      detail: reply.detail ?? "The actor did not find the target.",
    };
  }
  const clamp = (value: number, size: number) => Math.min(Math.max(Math.round(value), 0), size - 1);
  return {
    kind: "found",
    x: clamp(reply.x, frame.width),
    y: clamp(reply.y, frame.height),
  };
};

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const generators = yield* TextGenerators.TextGenerators;

  const selection = settings.getSettings.pipe(
    Effect.option,
    Effect.map((current) =>
      Option.isNone(current) ? null : current.value.desktopControlActorModelSelection,
    ),
  );

  const ask = Effect.fn("Actor.ask")(function* (frame: Frame, prompt: string) {
    const model = yield* selection;
    if (model === null) {
      return yield* new ActorError({
        reason: "Tandem has no actor model. The user picks one in Settings > Labs > Tandem.",
      });
    }
    return yield* generators
      .look(model.instanceId, model.model, prompt, [{ mimeType: "image/jpeg", data: frame.data }])
      .pipe(
        Effect.mapError((error) => new ActorError({ reason: error.detail })),
        Effect.timeoutOrElse({
          duration: ASK_TIMEOUT,
          orElse: () => Effect.fail(new ActorError({ reason: "The actor model took too long." })),
        }),
      );
  });

  return Actor.of({
    configured: selection.pipe(Effect.map((model) => model !== null)),
    locate: Effect.fn("Actor.locate")(function* (frame, step) {
      const text = yield* ask(frame, locatePrompt(frame, step));
      const reply = yield* decodeLocate(extractJsonObject(text)).pipe(
        Effect.mapError(unreadable(text)),
      );
      return readLocate(frame, reply);
    }),
    check: Effect.fn("Actor.check")(function* (frame, expect) {
      const text = yield* ask(frame, checkPrompt(frame, expect));
      return yield* decodeCheck(extractJsonObject(text)).pipe(Effect.mapError(unreadable(text)));
    }),
  });
});

export const layer = Layer.effect(Actor, make);
