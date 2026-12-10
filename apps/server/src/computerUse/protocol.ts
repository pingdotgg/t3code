import * as Schema from "effect/Schema";

const BoundedText = Schema.String.check(Schema.isMaxLength(16_384));
/** One request frame to the worker: the longest text, escaped, plus its target. */
export const MAX_REQUEST_BYTES = 262_144;
const ScrollDelta = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: -2000, maximum: 2000 }),
);
const PixelCoordinate = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0, maximum: 100_000 }),
);
/** A pixel in the latest window capture of the app (includeImage=true). */
const ImagePoint = Schema.Struct({ x: PixelCoordinate, y: PixelCoordinate });
const ElementName = Schema.String.check(Schema.isMaxLength(500));
const ElementRole = Schema.String.check(Schema.isMaxLength(64));
/** An element of the same snapshot, by ref or exact name (plus role when names repeat). */
const ElementRef = Schema.Union([
  Schema.Struct({ ref: Schema.Int }),
  Schema.Struct({ name: ElementName, role: Schema.optionalKey(ElementRole) }),
]);
const KeySpec = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const KeyRepeat = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }));
const MenuPath = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
).check(Schema.isMinLength(1), Schema.isMaxLength(6));
const WaitMs = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5000 }));
/**
 * Pointer steps reach the app in the background by default. `foreground: true`
 * instead moves the user's real pointer when the app is already frontmost and
 * owns the target points, for the rare control that ignores posted input.
 */
const Foreground = { foreground: Schema.optionalKey(Schema.Boolean) };

/**
 * One computer_action step, in the flat shape and field names of preview_act,
 * so agents drive apps and tabs with the same verbs. A step targets an element
 * (ref, or name plus role) or a capture pixel (x, y); planStep checks the
 * fields its action needs and maps it to a worker action.
 */
export const ComputerStep = Schema.Struct({
  action: Schema.Literals([
    "click",
    "hover",
    "type",
    "press",
    "scroll",
    "drag",
    "perform",
    "menu",
    "wait",
  ]),
  ref: Schema.optionalKey(Schema.Int),
  name: Schema.optionalKey(ElementName),
  role: Schema.optionalKey(ElementRole),
  x: Schema.optionalKey(PixelCoordinate),
  y: Schema.optionalKey(PixelCoordinate),
  button: Schema.optionalKey(Schema.Literals(["left", "right"])),
  clickCount: Schema.optionalKey(Schema.Literals([1, 2])),
  text: Schema.optionalKey(BoundedText),
  clear: Schema.optionalKey(Schema.Boolean),
  key: Schema.optionalKey(KeySpec),
  modifiers: Schema.optionalKey(Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"]))),
  repeat: Schema.optionalKey(KeyRepeat),
  deltaX: Schema.optionalKey(ScrollDelta),
  deltaY: Schema.optionalKey(ScrollDelta),
  /** Where a drag drops. */
  target: Schema.optionalKey(Schema.Union([ImagePoint, ElementRef])),
  /** An accessibility action the element lists, such as expand or raise. */
  perform: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  path: Schema.optionalKey(MenuPath),
  ms: Schema.optionalKey(WaitMs),
  ...Foreground,
});
export type ComputerStep = typeof ComputerStep.Type;

/** What the native worker runs for one planned step. */
export const ComputerAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("press") }),
  Schema.Struct({ kind: Schema.Literal("move"), ...Foreground }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    button: Schema.Literals(["left", "right"]),
    count: Schema.Literals([1, 2]),
    ...Foreground,
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    dx: ScrollDelta,
    dy: ScrollDelta,
    ...Foreground,
  }),
  Schema.Struct({ kind: Schema.Literal("type"), text: BoundedText, replace: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("perform"),
    // The raw descriptor of a custom action runs longer than the title agents see.
    action: Schema.String.check(Schema.isMaxLength(1000)),
  }),
  // A key or shortcut such as "Return", "Escape", "Down" or "cmd+shift+t".
  Schema.Struct({
    kind: Schema.Literal("key"),
    key: KeySpec,
    repeat: Schema.optionalKey(KeyRepeat),
  }),
  // A menu bar command by titles, such as ["File", "New Window"].
  Schema.Struct({ kind: Schema.Literal("menu"), path: MenuPath }),
  Schema.Struct({ kind: Schema.Literal("wait"), ms: WaitMs }),
  // Pointer input at a pixel of the latest window capture, for content
  // without usable accessibility controls (canvases, games, custom views).
  Schema.Struct({
    kind: Schema.Literal("click_at"),
    ...ImagePoint.fields,
    button: Schema.Literals(["left", "right"]),
    count: Schema.Literals([1, 2]),
    ...Foreground,
  }),
  Schema.Struct({ kind: Schema.Literal("move_at"), ...ImagePoint.fields, ...Foreground }),
  // Drags from the step's element, or from a capture pixel, to an element or a capture pixel.
  Schema.Struct({
    kind: Schema.Literal("drag"),
    from: Schema.optionalKey(ImagePoint),
    to: Schema.Union([ImagePoint, ElementRef]),
    ...Foreground,
  }),
]);
export type ComputerAction = typeof ComputerAction.Type;

const Bounds = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
/** The window an image shows, in the screen's logical points. */
const CaptureWindow = Schema.Struct({ id: Schema.Int, bounds: Bounds });
const ScreenPoint = Schema.Struct({ x: Schema.Number, y: Schema.Number });
const ComputerElement = Schema.Struct({
  ref: Schema.Int,
  role: Schema.String,
  name: Schema.NullOr(Schema.String),
  value: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  editable: Schema.Boolean,
  actions: Schema.Array(Schema.String),
  bounds: Schema.NullOr(Bounds),
  description: Schema.NullOr(Schema.String),
  /** Notable states: focused, selected, checked, mixed, expanded, collapsed, offscreen. */
  states: Schema.Array(Schema.String),
  /** Nesting among returned elements; anonymous containers are not counted. */
  depth: Schema.Int,
  /** Names of the nearest named ancestors, outermost first, for query results. */
  context: Schema.optionalKey(Schema.Array(Schema.String)),
});

const ElementTarget = Schema.Struct({
  ...ComputerElement.fields,
  path: Schema.Array(Schema.Int),
  stableId: Schema.NullOr(Schema.String),
});
export type ElementTarget = typeof ElementTarget.Type;

const SnapshotOptions = Schema.Struct({
  /** Case-insensitive words that must all appear in an element's name, value or description. */
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  roles: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(64)))),
  /** Walk only this element's subtree. */
  root: Schema.optionalKey(ElementTarget),
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 })),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
  includeOffscreen: Schema.Boolean,
});
export type SnapshotOptions = typeof SnapshotOptions.Type;

export const WorkerRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    app: Schema.String,
    includeImage: Schema.Boolean,
    options: SnapshotOptions,
  }),
  Schema.Struct({
    kind: Schema.Literal("action"),
    app: Schema.String,
    pid: Schema.Int,
    target: Schema.NullOr(ElementTarget),
    action: ComputerAction,
    /** Where an element drag drops. */
    drop: Schema.optionalKey(ElementTarget),
    /** Capture pixels mapped to screen points: `to` is where click_at, move_at or a drag ends. */
    screen: Schema.optionalKey(
      Schema.Struct({
        window: CaptureWindow,
        from: Schema.optionalKey(ScreenPoint),
        to: Schema.optionalKey(ScreenPoint),
      }),
    ),
  }),
  Schema.Struct({ kind: Schema.Literal("open"), app: Schema.String, activate: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("permissions") }),
]);
export type WorkerRequest = typeof WorkerRequest.Type;

const NativeSnapshot = Schema.Struct({
  app: Schema.String,
  pid: Schema.Int,
  truncated: Schema.Boolean,
  /** Pass as offset to read the elements after this page. */
  nextOffset: Schema.optionalKey(Schema.Int),
  /** Elements skipped because they lie outside their window or scroll area. */
  offscreen: Schema.Int,
  /** Top-level menu bar titles, for menu actions. */
  menus: Schema.optionalKey(Schema.Array(Schema.String)),
  frontmost: Schema.Boolean,
  elements: Schema.Array(ElementTarget),
  image: Schema.optionalKey(
    Schema.Struct({
      data: Schema.String,
      mimeType: Schema.Literal("image/png"),
      width: Schema.Int,
      height: Schema.Int,
      /** The captured window, so capture pixels can be mapped back to the screen. */
      window: CaptureWindow,
    }),
  ),
});
export type NativeSnapshot = typeof NativeSnapshot.Type;

const FailureStage = Schema.Literals([
  "request",
  "load",
  "app_lookup",
  "element_tree",
  "action",
  "capture",
  "worker_start",
  "worker_exit",
  "worker_response",
]);
export type FailureStage = typeof FailureStage.Type;
const FailureDetail = Schema.Struct({
  stage: FailureStage,
  reason: Schema.Literals([
    "type_error",
    "invalid_argument",
    "timeout",
    "native_error",
    "unknown",
    "accessibility_permission",
    "screen_recording_permission",
    "command_failed",
  ]),
  /** What a failed helper command printed, on one line without paths. */
  output: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
});

/** Set when the target app came forward on its own and was sent back behind the user's app. */
const SentBack = { sentBack: Schema.optionalKey(Schema.Literal(true)) };
export const WorkerResponse = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    ...SentBack,
    snapshot: Schema.optionalKey(NativeSnapshot),
    permissions: Schema.optionalKey(
      Schema.Struct({ accessibility: Schema.Boolean, screenRecording: Schema.Boolean }),
    ),
    /** How an action was delivered. */
    via: Schema.optionalKey(
      Schema.Literals([
        "accessibility",
        "keyboard_event",
        "menu",
        "pointer_event",
        "pointer",
        "launch_services",
      ]),
    ),
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    ...SentBack,
    code: Schema.Literals([
      "unavailable",
      "permissions",
      "app_not_running",
      "target_changed",
      "unsupported_action",
      "capture_requires_foreground",
      "input_requires_foreground",
      "password_field",
      "menu_not_found",
      "menu_item_disabled",
      "failed",
    ]),
    detail: Schema.optionalKey(FailureDetail),
    /** Menu titles available where a menu path stopped matching. */
    available: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);
export type WorkerResponse = typeof WorkerResponse.Type;

/** A window capture the worker writes in the temp directory and deletes once read. */
export const captureFileName = (workerPid: number, windowId: number) =>
  `t3-computer-${workerPid}-${windowId}.png`;
/** Every capture name of one worker, so the driver can delete what a killed worker left. */
export const captureFilePrefix = (workerPid: number) => `t3-computer-${workerPid}-`;

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  code: Schema.Literals([
    "disabled",
    "app_denied",
    "capture_denied",
    "snapshot_expired",
    "invalid_ref",
    "invalid_input",
    "unavailable",
    "permissions",
    "app_not_running",
    "target_changed",
    "unsupported_action",
    "capture_requires_foreground",
    "input_requires_foreground",
    "password_field",
    "invalid_point",
    "menu_not_found",
    "menu_item_disabled",
    "invalid_key",
    "failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
  detail: Schema.optionalKey(FailureDetail),
  available: Schema.optionalKey(Schema.Array(Schema.String)),
}) {
  override get message(): string {
    switch (this.code) {
      case "disabled":
        return "Computer use is off. Enable it in Settings → Devices → Computer use on the environment you want to control.";
      case "app_denied":
        return "This app is not allowed for computer use. Ask the user to enable Allow all computer apps or add it to Allowed computer apps in Settings → Devices → Computer use.";
      case "capture_denied":
        return "Screen capture is off. Ask the user to enable it in Settings → Devices → Computer use, or request a text-only snapshot.";
      case "snapshot_expired":
        return "Take a fresh computer_snapshot before acting. Snapshots expire after ten minutes or when another agent acts on the same app, and are replaced by the snapshot an action returns.";
      case "invalid_ref":
        return "That ref was not in the snapshot, a name matched no element or several (add role, or use a ref), or this action needs a target. Use the latest snapshot.";
      case "invalid_input":
        return "Invalid computer-use request. Check the tool's parameters.";
      case "permissions":
        if (this.detail?.reason === "screen_recording_permission")
          return "The native accessibility library requires macOS Screen & System Audio Recording permission even for text-only snapshots. Ask the user to grant it to the T3 host on that machine. T3's separate screenshot setting remains off unless enabled.";
        if (this.detail?.reason === "accessibility_permission")
          return "macOS has not let the process running the T3 native helper control apps. Ask the user to allow the T3 host on that machine in System Settings → Privacy & Security, under Accessibility (macOS 26 and earlier), Device Control and Data Access (macOS 27.0 to 27.2) or System & App Protection Override (macOS 27.3 and later).";
        return "The environment needs operating-system Accessibility or Screen Recording permission. Ask the user to grant it on that machine.";
      case "target_changed":
        return "The app, element or captured window changed. Take a fresh computer_snapshot before acting (with includeImage=true for steps at x, y).";
      case "app_not_running":
        return "That app is not running on the environment machine. Open it with computer_open.";
      case "unsupported_action":
        return "This element does not support that accessibility action. Use an action listed in a fresh snapshot.";
      case "capture_requires_foreground":
        return "The app has no visible window to capture. Open or unminimize one, or use includeImage=false.";
      case "input_requires_foreground":
        return "This step needs the user's real pointer (foreground: true), and the target was not reachable: the app is not frontmost, has no window there, or another window covers the target. Prefer an accessibility step (click on an element listing press, type, press, menu, perform) or the same pointer step without foreground; those run in the background. Otherwise ask the user to bring the app forward, then take a fresh snapshot.";
      case "password_field":
        return "A password field has focus, and agents never type into password fields. Typing stops there, so text before a Tab or Return in the same step may already be typed. Ask the user to complete it, or press Tab or Escape to leave it.";
      case "invalid_point":
        return "A step's x, y and a drag target's x, y are pixels of the app's latest window image and must lie inside it. Take computer_snapshot with includeImage=true and read coordinates from that image.";
      case "menu_not_found":
        return `No enabled menu item matched that path.${this.available?.length ? ` Available here: ${this.available.join(", ")}.` : ""} An app in the background can leave out items that act on its window.`;
      case "menu_item_disabled":
        return "That menu item is there but disabled right now. Some apps enable an item only while they are in front, as Finder does for New Folder; if the user is away or asks for it, use computer_open with activate=true and retry. Otherwise use another control for the same thing.";
      case "invalid_key":
        return "Unknown key. Use names like Return, Tab, Escape, Space, Delete, Up, Down, Left, Right, Home, End, PageUp, PageDown, F1-F12, or a character, optionally with cmd+, shift+, option+ or ctrl+ (for example cmd+shift+t). Use type for text.";
      case "unavailable":
        return "Native computer use is currently supported on macOS environments only.";
      default:
        return `Computer use did not complete${this.detail ? ` (${this.detail.stage}: ${this.detail.reason}${this.detail.output ? `: ${this.detail.output}` : ""})` : ""}. An action may already have happened; inspect a fresh snapshot before trying again.`;
    }
  }
}
