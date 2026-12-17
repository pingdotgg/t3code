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

/** A mark the agent drew, in the pixels of the display it is on. */
export const DesktopInk = Schema.Struct({
  id: Schema.String,
  shape: Schema.String,
  display: Schema.Int,
  points: Schema.Array(Schema.Struct({ x: Schema.Int, y: Schema.Int })),
  radius: Schema.optional(Schema.Int),
  width: Schema.optional(Schema.Int),
  height: Schema.optional(Schema.Int),
  text: Schema.optional(Schema.String),
  /** `#rrggbb`; unset is the default indigo. */
  color: Schema.optional(Schema.String),
  /** The box behind text and labels; unset is the default. */
  background: Schema.optional(Schema.String),
});
export type DesktopInk = typeof DesktopInk.Type;

export const DesktopObserveResult = Schema.Struct({
  display: Schema.Int,
  displays: Schema.Array(DesktopDisplay),
  frontApp: Schema.NullOr(Schema.String),
  /** In this screenshot's pixels; null when the pointer is on another display. */
  pointer: Schema.NullOr(Schema.Struct({ x: Schema.Int, y: Schema.Int })),
  /** Every mark still on screen, on any display. */
  ink: Schema.Array(DesktopInk),
  screenshot: Schema.Struct({
    mimeType: Schema.Literal("image/jpeg"),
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
      'One command per line, run in order. Coordinates are pixels of the last desktop_observe screenshot of this display. Input: click X Y | double-click X Y | right-click X Y | move X Y (each also takes a description instead of X Y, such as click "the Send button in Slack", when a click finder is set up; it is found on the screen as the lines before it leave it) | drag X1 Y1 X2 Y2 | scroll up|down|left|right [N] [X Y] | type "text" (JSON string; \\n presses Return) | press cmd+shift+t (keys: a-z 0-9 return tab space escape delete forward-delete up down left right home end pageup pagedown f1-f12; modifiers cmd shift ctrl alt fn) | open "App Name" | wait SECONDS | pill X Y (moves the TruHub pill, the bar showing your status, so its top centre is there, such as when it covers what you need; pill home puts it back). Ink, drawn on screen for the user until cleared: point X Y ["label"] [C] | text X Y "words" [C] [on C] | circle X Y R [C] | arrow X1 Y1 X2 Y2 [C] | highlight X Y W H [C] | clear [#id]. C is a colour, a name (red orange yellow green teal blue indigo purple pink black white gray and more) or a hex like #ff8800; ink is indigo unless the user wants another colour. For text, C colours the words and "on C" the box behind them. Clicks bring their window to the front.',
  }),
});
export type DesktopActInput = typeof DesktopActInput.Type;

export const DesktopActLineResult = Schema.Struct({
  line: Schema.String,
  status: Schema.Literals(["done", "failed", "skipped"]),
  detail: Schema.optional(Schema.String),
  /** How long the line took, the click finder included. */
  seconds: Schema.optional(Schema.Number),
  /** Where a description was found, in the screenshot's pixels. */
  found: Schema.optional(Schema.Struct({ x: Schema.Int, y: Schema.Int })),
});
export type DesktopActLineResult = typeof DesktopActLineResult.Type;

export const DesktopActResult = Schema.Struct({
  results: Schema.Array(DesktopActLineResult),
  /** Why the batch ended early: the user stopped desktop control. */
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
