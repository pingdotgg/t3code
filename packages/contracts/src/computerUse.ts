import * as Schema from "effect/Schema";

const AppTarget = Schema.String.check(Schema.isTrimmed())
  .check(Schema.isNonEmpty())
  .check(Schema.isMaxLength(256))
  .annotate({ description: "App name or bundle id, e.g. 'TextEdit' or 'com.apple.TextEdit'." });

const Ref = Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(16));

export const ComputerApp = Schema.Struct({
  name: Schema.String,
  bundleId: Schema.NullOr(Schema.String),
  pid: Schema.NullOr(Schema.Int),
  active: Schema.Boolean,
  hidden: Schema.Boolean,
});
export type ComputerApp = typeof ComputerApp.Type;

export const ComputerStatus = Schema.Struct({
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
  frontmost: Schema.NullOr(ComputerApp),
  apps: Schema.Array(ComputerApp),
});
export type ComputerStatus = typeof ComputerStatus.Type;

export const ComputerSnapshotInput = Schema.Struct({
  app: AppTarget,
  window: Schema.optional(Schema.String.check(Schema.isMaxLength(200))).annotate({
    description: "Part of a window title. Default: the app's focused window.",
  }),
  mode: Schema.optional(Schema.Literals(["tree", "screenshot", "both"])).annotate({
    description:
      "Default tree. screenshot/both add the window's pixels, which computer_act x/y use.",
  }),
  full: Schema.optional(
    Schema.Boolean.annotate({ description: "The whole tree, not changes since your last read." }),
  ),
});
export type ComputerSnapshotInput = typeof ComputerSnapshotInput.Type;

export const ComputerScreenshot = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});

const TreeFields = {
  tree: Schema.optional(Schema.String).annotate({
    description:
      "Accessibility tree, or only its changes since your last read of this app. Target elements with their `ref`.",
  }),
  truncated: Schema.optional(Schema.Boolean),
};

export const ComputerSnapshot = Schema.Struct({
  app: Schema.String,
  bundleId: Schema.NullOr(Schema.String),
  window: Schema.String,
  windows: Schema.Array(Schema.String),
  ...TreeFields,
  screenshot: Schema.optional(ComputerScreenshot),
  screenshotError: Schema.optional(Schema.String),
});
export type ComputerSnapshot = typeof ComputerSnapshot.Type;

export const ComputerActAction = Schema.Literals([
  "click",
  "double_click",
  "right_click",
  "type",
  "set_value",
  "press",
  "scroll",
  "drag",
  "focus",
  "paste",
  "secondary",
  "select_text",
]);
export type ComputerActAction = typeof ComputerActAction.Type;

const Text = Schema.String.check(Schema.isMaxLength(20_000));

export const ComputerAction = Schema.Struct({
  action: ComputerActAction,
  ref: Schema.optional(Ref),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  toRef: Schema.optional(Ref),
  toX: Schema.optional(Schema.Finite),
  toY: Schema.optional(Schema.Finite),
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
  clickCount: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  key: Schema.optional(Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64))),
  duration: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 30 }))),
  text: Schema.optional(Text),
  value: Schema.optional(Text),
  format: Schema.optional(Schema.Literals(["text", "markdown", "html"])),
  direction: Schema.optional(Schema.Literals(["up", "down", "left", "right"])),
  amount: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 50 }))),
  name: Schema.optional(Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(64))),
  prefix: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
  suffix: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))),
  cursor: Schema.optional(Schema.Literals(["before", "after"])),
});
export type ComputerAction = typeof ComputerAction.Type;

const pointCount = (ref: unknown, x: unknown, y: unknown) =>
  (ref === undefined ? 0 : 1) + (x === undefined && y === undefined ? 0 : 1);

/** One flat shape for every action, advertised as is; the server decodes with this. */
export const ComputerActionStrict = ComputerAction.check(
  Schema.makeFilter((input) => {
    if ((input.x === undefined) !== (input.y === undefined)) {
      return "Coordinates require both x and y.";
    }
    if ((input.toX === undefined) !== (input.toY === undefined)) {
      return "Coordinates require both toX and toY.";
    }
    const from = pointCount(input.ref, input.x, input.y);
    switch (input.action) {
      case "click":
      case "double_click":
      case "right_click":
        return from === 1 || `${input.action} needs exactly one of ref or x/y.`;
      case "type":
        return (input.text !== undefined && input.x === undefined) || "type needs text.";
      case "set_value":
        return (
          (input.ref !== undefined && input.value !== undefined) || "set_value needs ref and value."
        );
      case "press":
        return (
          (input.key !== undefined && input.x === undefined) ||
          "press needs key, and ref or nothing."
        );
      case "scroll":
        return (input.direction !== undefined && from <= 1) || "scroll needs direction.";
      case "drag":
        return (
          (from === 1 && pointCount(input.toRef, input.toX, input.toY) === 1) ||
          "drag needs one start (ref or x/y) and one end (toRef or toX/toY)."
        );
      case "focus":
        return input.ref !== undefined || "focus needs ref.";
      case "paste":
        return (
          (input.text !== undefined && input.text !== "" && input.x === undefined) ||
          "paste needs text, and ref or nothing."
        );
      case "secondary":
        return (
          (input.ref !== undefined && input.name !== undefined) ||
          "secondary needs ref and a name the element lists."
        );
      case "select_text":
        return (
          (input.ref !== undefined && input.text !== undefined && input.text !== "") ||
          "select_text needs ref and text."
        );
    }
  }),
);

const ActInputFields = {
  app: AppTarget,
  window: ComputerSnapshotInput.fields.window,
  snapshot: Schema.optional(
    Schema.Boolean.annotate({
      description: "Default true: return the tree's changes once the app settles.",
    }),
  ),
};

export const ComputerActInput = Schema.Struct({
  ...ActInputFields,
  actions: Schema.Array(ComputerAction).check(Schema.isMinLength(1)).check(Schema.isMaxLength(20)),
});
export type ComputerActInput = typeof ComputerActInput.Type;

export const ComputerActInputStrict = Schema.Struct({
  ...ActInputFields,
  actions: Schema.Array(ComputerActionStrict)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(20)),
});

export const ComputerActResult = Schema.Struct({
  app: Schema.String,
  window: Schema.optional(Schema.String),
  ...TreeFields,
});
export type ComputerActResult = typeof ComputerActResult.Type;

export const ComputerOpenAppInput = Schema.Struct({ app: AppTarget });
export type ComputerOpenAppInput = typeof ComputerOpenAppInput.Type;

export const ComputerUseOperation = Schema.Literals(["status", "snapshot", "act", "open_app"]);
export type ComputerUseOperation = typeof ComputerUseOperation.Type;

export const ComputerUseErrorReason = Schema.Literals([
  "unsupported",
  "accessibility_denied",
  "screen_recording_denied",
  "app_not_found",
  "app_not_running",
  "no_window",
  "stale_ref",
  "no_screenshot",
  "app_denied",
  "terminal_not_allowed",
  "declined",
  "approval_unconfirmed",
  "approval_unavailable",
  "stopped",
  "timeout",
  "invalid_request",
  "failed",
]);
export type ComputerUseErrorReason = typeof ComputerUseErrorReason.Type;

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  operation: ComputerUseOperation,
  reason: ComputerUseErrorReason,
  /** The app the request named, when it got that far. */
  app: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
}) {
  override get message(): string {
    const app = this.app ?? "that app";
    switch (this.reason) {
      case "unsupported":
        return "Computer use needs the T3 Code desktop app on macOS.";
      case "accessibility_denied":
        return "T3 Code does not have Accessibility permission on this Mac. Ask the user to grant it in Settings → Computer use, then retry.";
      case "screen_recording_denied":
        return "T3 Code does not have Screen Recording permission on this Mac. Ask the user to grant it in Settings → Computer use.";
      case "app_not_found":
        return `No app named ${app} is installed. computer_status lists running apps.`;
      case "app_not_running":
        return `${app} is not running. Start it with computer_open_app.`;
      case "no_window":
        return this.detail
          ? `${app} has no matching window. Windows: ${this.detail}.`
          : `${app} has no open window.`;
      case "stale_ref":
        return `That ref is not in the app any more${this.detail ? ` (${this.detail})` : ""}. Read it again with computer_snapshot and use its refs.`;
      case "no_screenshot":
        return "x/y use the pixels of the last screenshot of this app. Take computer_snapshot with mode screenshot first, or target a ref.";
      case "app_denied":
        return `T3 Code never lets agents control ${app}.`;
      case "terminal_not_allowed":
        return `Agents may control terminal apps such as ${app} only after the user allows terminals in Settings → Computer use.`;
      case "declined":
        return `The user did not allow you to control ${app}. Do not retry unless they ask.`;
      case "approval_unconfirmed":
        return `The user's approval to control ${app} could not be confirmed. Ask them to try again.`;
      case "approval_unavailable":
        return `This agent cannot ask the user for approval. Ask them to add ${app} under Always allowed apps in Settings → Computer use.`;
      case "stopped":
        return "The user stopped computer use. Do not continue unless they ask.";
      case "timeout":
        return "The Mac did not answer in time. The action may have run; check with computer_snapshot before retrying.";
      case "invalid_request":
        return this.detail ?? "Invalid computer use request.";
      case "failed":
        return this.detail ? `Computer use: ${this.detail}` : "The computer use action failed.";
    }
  }
}

export const ComputerUseAllowedApp = Schema.Struct({
  bundleId: Schema.String.check(Schema.isNonEmpty()).check(Schema.isMaxLength(256)),
  name: Schema.String.check(Schema.isMaxLength(256)),
});
export type ComputerUseAllowedApp = typeof ComputerUseAllowedApp.Type;

export const ComputerUseSetupStatus = Schema.Struct({
  /** False off macOS, outside the desktop app, or when this build has no helper. */
  supported: Schema.Boolean,
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
  /** Running apps an agent could be allowed to control, for the allow list. */
  apps: Schema.Array(ComputerUseAllowedApp),
});
export type ComputerUseSetupStatus = typeof ComputerUseSetupStatus.Type;
