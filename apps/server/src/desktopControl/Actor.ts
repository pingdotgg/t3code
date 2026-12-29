import type { DesktopStep } from "@t3tools/contracts/desktopControl";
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

/** Vision models trained natively on a 0-1000 coordinate grid rather than raw screenshot pixels. */
export const usesNormalizedGrid = (model: string) => /qwen3[._-]?vl|holo/i.test(model);

const locatePrompt = (frame: Frame, step: DesktopStep, normalized: boolean) => {
  const coords = normalized
    ? `integers from 0 to 1000 (0 is left/top, 1000 is right/bottom of this ${frame.width}x${frame.height} image)`
    : `the pixel to click in this ${frame.width}x${frame.height} image`;
  return `You are the eyes of a desktop assistant. The image is a screenshot of one Mac display, ${frame.width}x${frame.height} pixels. Another model planned this step:

${stepWords(step)}

Find the target on the screenshot. Reply with only one JSON object, no prose:
- found: {"found": true, "x": <int>, "y": <int>} where x and y are ${coords} (single numbers, not arrays). Give your best guess when you are not sure.
- not found: {"found": false, "reason": "not-found" | "ambiguous", "detail": "<one short sentence>"}, with ambiguous when more than one thing matches and the target does not say which.`;
};

const checkPrompt = (frame: Frame, expect: string) =>
  `The image is a screenshot of one Mac display, ${frame.width}x${frame.height} pixels. Does it show this?

${expect}

Reply with only one JSON object, no prose: {"met": <bool>, "observed": "<one short sentence on what the screen shows about it>"}`;

const CoordNumber = Schema.Union([Schema.Finite, Schema.NumberFromString]);
const CoordSingle = Schema.Tuple([CoordNumber]);
const CoordPair = Schema.Tuple([CoordNumber, CoordNumber]);
const CoordBox = Schema.Tuple([CoordNumber, CoordNumber, CoordNumber, CoordNumber]);
const CoordValue = Schema.Union([CoordNumber, CoordSingle, CoordPair, CoordBox]);

const LocateReply = Schema.Struct({
  found: Schema.Boolean,
  x: Schema.optional(CoordValue),
  y: Schema.optional(CoordValue),
  point: Schema.optional(CoordPair),
  bbox_2d: Schema.optional(CoordBox),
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

const middle = (value: number | readonly [number, ...Array<number>]) =>
  typeof value === "number" ? value : (value[0] + (value.at(-1) ?? value[0])) / 2;

const extractPoint = (reply: typeof LocateReply.Type): { x: number; y: number } | undefined => {
  if (Array.isArray(reply.x) && reply.x.length === 4) {
    return { x: (reply.x[0] + reply.x[2]) / 2, y: (reply.x[1] + reply.x[3]) / 2 };
  }
  // Some models answer each axis as a range, such as x [24, 54] and y [55].
  if (Array.isArray(reply.y) && reply.x !== undefined) {
    return { x: middle(reply.x), y: middle(reply.y) };
  }
  if (Array.isArray(reply.x)) {
    if (typeof reply.y === "number") return { x: reply.x[0], y: reply.y };
    return reply.x.length === 2 ? { x: reply.x[0], y: reply.x[1] } : undefined;
  }
  if (typeof reply.x === "number" && typeof reply.y === "number") {
    return { x: reply.x, y: reply.y };
  }
  if (reply.point !== undefined) {
    return { x: reply.point[0], y: reply.point[1] };
  }
  if (reply.bbox_2d !== undefined) {
    return {
      x: (reply.bbox_2d[0] + reply.bbox_2d[2]) / 2,
      y: (reply.bbox_2d[1] + reply.bbox_2d[3]) / 2,
    };
  }
  return undefined;
};

/** The actor's reply as a point in the frame, or a reason to hand back. */
const readLocate = (frame: Frame, reply: typeof LocateReply.Type, normalized: boolean): Located => {
  const point = reply.found ? extractPoint(reply) : undefined;
  if (!reply.found || point === undefined) {
    return {
      kind: "escalate",
      reason: reply.reason === "ambiguous" ? "ambiguous" : "not-found",
      detail: reply.detail ?? "The actor did not find the target.",
    };
  }
  const scale = normalized && point.x >= 0 && point.x <= 1000 && point.y >= 0 && point.y <= 1000;
  const rawX = scale ? (point.x / 1000) * frame.width : point.x;
  const rawY = scale ? (point.y / 1000) * frame.height : point.y;
  const clamp = (value: number, size: number) => Math.min(Math.max(Math.round(value), 0), size - 1);
  return {
    kind: "found",
    x: clamp(rawX, frame.width),
    y: clamp(rawY, frame.height),
  };
};

export const parseLocateReply = (
  frame: Frame,
  text: string,
  options?: { readonly normalized?: boolean },
): Effect.Effect<Located, ActorError> =>
  decodeLocate(extractJsonObject(text)).pipe(
    Effect.map((reply) => readLocate(frame, reply, options?.normalized ?? false)),
    Effect.mapError(unreadable(text)),
  );

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const generators = yield* TextGenerators.TextGenerators;

  const selection = settings.getSettings.pipe(
    Effect.option,
    Effect.map((current) =>
      Option.isNone(current) ? null : current.value.desktopControlActorModelSelection,
    ),
  );

  const ask = Effect.fn("Actor.ask")(function* (
    frame: Frame,
    promptFor: (model: string) => string,
  ) {
    const model = yield* selection;
    if (model === null) {
      return yield* new ActorError({
        reason: "Tandem has no actor model. The user picks one in Settings → Tandem.",
      });
    }
    const text = yield* generators
      .look(model.instanceId, model.model, promptFor(model.model), [
        { mimeType: "image/jpeg", data: frame.data },
      ])
      .pipe(
        Effect.mapError((error) => new ActorError({ reason: error.detail })),
        Effect.timeoutOrElse({
          duration: ASK_TIMEOUT,
          orElse: () => Effect.fail(new ActorError({ reason: "The actor model took too long." })),
        }),
      );
    return { model: model.model, text };
  });

  return Actor.of({
    configured: selection.pipe(Effect.map((model) => model !== null)),
    locate: Effect.fn("Actor.locate")(function* (frame, step) {
      const { model, text } = yield* ask(frame, (name) =>
        locatePrompt(frame, step, usesNormalizedGrid(name)),
      );
      return yield* parseLocateReply(frame, text, { normalized: usesNormalizedGrid(model) });
    }),
    check: Effect.fn("Actor.check")(function* (frame, expect) {
      const { text } = yield* ask(frame, () => checkPrompt(frame, expect));
      return yield* decodeCheck(extractJsonObject(text)).pipe(Effect.mapError(unreadable(text)));
    }),
  });
});

export const layer = Layer.effect(Actor, make);
