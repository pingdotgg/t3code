import * as Schema from "effect/Schema";

const DisplayIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  description: "Display from `displays`; 0 is the main display. Default 0.",
});

export const DesktopDisplay = Schema.Struct({
  index: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
  main: Schema.Boolean,
});
export type DesktopDisplay = typeof DesktopDisplay.Type;

export const DesktopObserveInput = Schema.Struct({
  display: Schema.optional(DisplayIndex),
});
export type DesktopObserveInput = typeof DesktopObserveInput.Type;

export const DesktopObserveResult = Schema.Struct({
  display: Schema.Int,
  displays: Schema.Array(DesktopDisplay),
  frontApp: Schema.NullOr(Schema.String),
  /** In this screenshot's pixels; null when the pointer is on another display. */
  pointer: Schema.NullOr(Schema.Struct({ x: Schema.Int, y: Schema.Int })),
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    data: Schema.String,
    width: Schema.Int,
    height: Schema.Int,
  }),
});
export type DesktopObserveResult = typeof DesktopObserveResult.Type;

export const DesktopActInput = Schema.Struct({
  display: Schema.optional(DisplayIndex),
  commands: Schema.String.annotate({
    description:
      'One command per line, run in order. Coordinates are pixels of the last desktop_observe screenshot of this display. click X Y | double-click X Y | right-click X Y | move X Y | drag X1 Y1 X2 Y2 | scroll up|down|left|right [N] [X Y] | type "text" (JSON string; \\n presses Return) | press cmd+shift+t (keys: a-z 0-9 return tab space escape delete forward-delete up down left right home end pageup pagedown f1-f12; modifiers cmd shift ctrl alt fn) | open "App Name" | wait SECONDS (max 10)',
  }),
});
export type DesktopActInput = typeof DesktopActInput.Type;

export const DesktopActLineResult = Schema.Struct({
  line: Schema.String,
  status: Schema.Literals(["done", "refused", "failed", "skipped"]),
  detail: Schema.optional(Schema.String),
});
export type DesktopActLineResult = typeof DesktopActLineResult.Type;

export const DesktopActResult = Schema.Struct({
  results: Schema.Array(DesktopActLineResult),
  /** Why the batch ended early, such as the person pressing Escape. */
  stopped: Schema.optional(Schema.String),
});
export type DesktopActResult = typeof DesktopActResult.Type;

export class DesktopControlUnavailableError extends Schema.TaggedError<DesktopControlUnavailableError>()(
  "DesktopControlUnavailableError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** A command line that does not parse. Nothing in its batch ran. */
export class DesktopCommandError extends Schema.TaggedError<DesktopCommandError>()(
  "DesktopCommandError",
  { line: Schema.Int, reason: Schema.String },
) {
  override get message(): string {
    return `Line ${this.line}: ${this.reason} Nothing ran.`;
  }
}

export const DesktopControlError = Schema.Union([
  DesktopControlUnavailableError,
  DesktopCommandError,
]);
export type DesktopControlError = typeof DesktopControlError.Type;
