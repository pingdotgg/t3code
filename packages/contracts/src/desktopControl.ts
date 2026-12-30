import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

const DisplayIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  description:
    "Display from `displays`; 0 is the main display. Defaults to the display under the pointer.",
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
  /** `#rrggbb`, `#rrggbbaa`, or a semantic AppKit colour name (`primary`, `accent`, etc.). */
  color: Schema.optional(Schema.String),
  /** Fill colour for closed vector shapes (`rect`, `circle`). */
  fill: Schema.optional(Schema.String),
  /** The box behind text and labels, or a platter's tint (`none` for clear glass). */
  background: Schema.optional(Schema.String),
  /** The name the agent gave the mark with `id NAME`. */
  name: Schema.optional(Schema.String),
  /** An arc's ends, in degrees clockwise from 3 o'clock. */
  start: Schema.optional(Schema.Number),
  end: Schema.optional(Schema.Number),
  stroke: Schema.optional(Schema.Int),
  size: Schema.optional(Schema.Int),
  /** macOS Dynamic Type text style for labels (`title1`, `headline`, `body`, `caption1`, etc.). */
  textStyle: Schema.optional(Schema.String),
  font: Schema.optional(Schema.String),
  bold: Schema.optional(Schema.Boolean),
  /** Text drawn with a thick contrasting outline instead of a box. */
  outline: Schema.optional(Schema.Boolean),
  wrap: Schema.optional(Schema.Int),
  corner: Schema.optional(Schema.Int),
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
  /** Modifiers currently held by Tandem (e.g. `cmd`, `shift`), if any. */
  heldModifiers: Schema.optional(Schema.Array(Schema.String)),
  /** Monotonic uptime in seconds when this frame was captured. */
  monotonicSeconds: Schema.optional(Schema.Number),
  /** Tandem memory, when the thread has not been sent it as it stands. */
  memory: Schema.optional(Schema.String),
  /** How to work for the Tandem pill, when a pill thread's context may not have them. */
  tandemRules: Schema.optional(Schema.String),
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
      'One command per line, run in order. Coordinates are pixels of the last desktop_observe screenshot of this display. Input: click [X Y] | double-click [X Y] | right-click [X Y] | middle-click [X Y] (omit X Y to click in place; repeated clicks at the same spot within double-click interval auto-increment click count for double/triple clicks) | move X Y [MS|fast|balanced|deliberate|@SPEED] (prefix + or - on X or Y for relative offset; click/move also take a JSON description like click "the Send button" when a click finder is set up) | speed fast|balanced|deliberate | angle DEG (-360..360 cursor tilt) | drag X1 Y1 X2 Y2 | hold mouse|right-mouse|middle-mouse|KEYS, then move to drag along any path or press/click with modifiers held | release | scroll up|down|left|right [N|Npx] [X Y] (pixel-smooth scrolling, preserves held modifiers) | type "text" (JSON string; uses keyboard layout keycodes; \\n presses Return) | press cmd+shift+t (keys: a-z 0-9 return tab space escape delete forward-delete up down left right home end pageup pagedown f1-f12 right-shift right-opt right-ctrl right-cmd; modifiers cmd shift ctrl alt fn) | hotkey NAME (macOS system shortcut: spotlight spotlight_window mission_control application_windows show_desktop space_left space_right screenshot screenshot_region screenshot_to_clipboard screenshot_region_to_clipboard character_viewer look_up_word focus_menu_bar focus_dock focus_next_window focus_application_window focus_toolbar focus_floating_window focus_status_items focus_next_control toggle_full_keyboard_access toggle_dock_autohide toggle_voice_over previous_input_source next_input_source toggle_zoom zoom_in zoom_out toggle_zoom_smoothing invert_screen increase_contrast decrease_contrast help) | open "App Name" | wait SECONDS | sleep MS | confirm SECONDS X Y ["label"] (shows a floating countdown pill with Tab-to-continue) | confirm cancel | pill X Y | pill home. Drawing (persists per display until cleared; Liquid Glass platters are draggable and hover-dismissable): point X Y ["label"] | text X Y "words" | label X Y "words" [style largeTitle|title1|title2|title3|headline|body|callout|subheadline|footnote|caption1|caption2 | size N] [font "Name"] [bold|emphasized] [outline] [wrap W] (supports \\n and inline SF Symbols [[sf:symbol.name]]) | callout X Y [W H] "words" [style S|size N] [tint C] (the words on a glass card Tandem sizes and places beside the box X Y W H, never over it; for answers about something on screen) | circle X Y R [fill C] | arc X Y R START END | arrow X1 Y1 X2 Y2 | line X1 Y1 X2 Y2 | polyline X1 Y1 X2 Y2 ... | highlight X Y W H | rect|box X Y W H [fill C] | platter X Y W H [tint C|none] [radius N] | pen|pen2..pen7|marker|eraser [C] [size N] [@SPEED] X1 Y1 [X2 Y2 ...] [+] (or `pen up [X Y]` for physics-brushed freehand raster ink traced by an ink nib) | clear [#id|NAME|all]. Colours C accept named colours, semantic AppKit colours (primary, secondary, tertiary, accent, link, separator, primaryfill), #RGB, #RRGGBB, or #RRGGBBAA.',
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
  /** Tandem memory, when the thread has not been sent it as it stands. */
  memory: Schema.optional(Schema.String),
  /** How to work for the Tandem pill, when a pill thread's context may not have them. */
  tandemRules: Schema.optional(Schema.String),
});
export type DesktopActResult = typeof DesktopActResult.Type;

/** What the planner asks the actor to do (docs/internals/20_tandem-planner-actor.md). */
export const DesktopStepAction = Schema.Literals([
  "click",
  "double-click",
  "right-click",
  "type",
  "press",
  "scroll",
  "open",
]);
export type DesktopStepAction = typeof DesktopStepAction.Type;

export const DesktopStep = Schema.Struct({
  action: DesktopStepAction,
  target: Schema.optional(
    Schema.String.annotate({
      description:
        'What to act on, in words a person would use: "Sam Rivera in the Slack sidebar". Required for clicks. For type and scroll, the actor clicks it first; leave it out to type where focus is or scroll under the pointer.',
    }),
  ),
  text: Schema.optional(
    Schema.String.annotate({
      description:
        "type: the text (\n presses Return). press: keys such as cmd+t. open: the app name. scroll: up, down, left or right, with an optional count such as down 5.",
    }),
  ),
  expect: Schema.optional(
    Schema.String.annotate({
      description:
        'What the screen should show after this step, such as "the DM with Sam Rivera is open". The actor checks it and hands back when it does not match.',
    }),
  ),
});
export type DesktopStep = typeof DesktopStep.Type;

export const DesktopStepInput = Schema.Struct({
  display: Schema.optional(DisplayIndex),
  steps: Schema.Array(DesktopStep).check(Schema.isMinLength(1)),
});
export type DesktopStepInput = typeof DesktopStepInput.Type;

/** Why the actor handed a step back to the planner. */
export const DesktopEscalationReason = Schema.Literals(["not-found", "ambiguous", "unexpected"]);
export type DesktopEscalationReason = typeof DesktopEscalationReason.Type;

export const DesktopStepOutcome = Schema.Struct({
  step: Schema.Int,
  status: Schema.Literals(["done", "escalated", "failed", "skipped"]),
  /** The desktop_act line the step ran as. */
  line: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  /** Where the target was found, in the pixels of a desktop_observe screenshot of this display. */
  found: Schema.optional(Schema.Struct({ x: Schema.Int, y: Schema.Int })),
  /** What the actor saw when it checked `expect`. */
  observed: Schema.optional(Schema.String),
  seconds: Schema.optional(Schema.Number),
});
export type DesktopStepOutcome = typeof DesktopStepOutcome.Type;

export const DesktopStepResult = Schema.Struct({
  steps: Schema.Array(DesktopStepOutcome),
  escalation: Schema.optional(
    Schema.Struct({ step: Schema.Int, reason: DesktopEscalationReason, detail: Schema.String }),
  ),
  /** Why the batch ended early: the user stopped, steered or took the mouse. */
  stopped: Schema.optional(Schema.String),
  memory: Schema.optional(Schema.String),
  /** As on desktop_act, when a step's call was due them. */
  tandemRules: Schema.optional(Schema.String),
});
export type DesktopStepResult = typeof DesktopStepResult.Type;

export const TandemSpeakReplyInput = Schema.Struct({
  text: Schema.String.annotate({
    description: "1 to 600 characters.",
  }),
  aloud: Schema.optional(
    Schema.Boolean.annotate({
      description: "Also read it aloud. Defaults to false.",
    }),
  ),
  idempotencyKey: Schema.optional(
    Schema.String.annotate({
      description: "A key so a retry does not repeat this reply.",
    }),
  ),
});
export type TandemSpeakReplyInput = typeof TandemSpeakReplyInput.Type;

export const TandemSpeakReplyResult = Schema.Struct({
  spoken: Schema.Boolean.annotate({ description: "Whether the text was read aloud." }),
  shown: Schema.Boolean.annotate({ description: "Whether the text was shown in the pill." }),
  deduplicated: Schema.optional(
    Schema.Boolean.annotate({
      description: "True when this idempotencyKey was already used, so nothing was repeated.",
    }),
  ),
});
export type TandemSpeakReplyResult = typeof TandemSpeakReplyResult.Type;

export const TandemListeningInput = Schema.Struct({
  on: Schema.Boolean,
  sleeping: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "With on: rest until the user calls Tandem back. Needs the live session, which Settings > Tandem turns on.",
  }),
});
export type TandemListeningInput = typeof TandemListeningInput.Type;

export const TandemListeningResult = Schema.Struct({
  listening: Schema.Boolean,
  sleeping: Schema.optionalKey(Schema.Boolean),
});
export type TandemListeningResult = typeof TandemListeningResult.Type;

export const TandemUseThreadInput = Schema.Struct({
  threadId: Schema.optional(ThreadId.annotate({ description: "Defaults to this thread." })),
});
export type TandemUseThreadInput = typeof TandemUseThreadInput.Type;

export const TandemUseThreadResult = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
});
export type TandemUseThreadResult = typeof TandemUseThreadResult.Type;

export const TandemPromoteInput = Schema.Struct({
  bubbleId: Schema.optional(
    Schema.String.annotate({
      description: "A bubble on the Tandem board, such as 'b3'. Defaults to this thread's own.",
    }),
  ),
});
export type TandemPromoteInput = typeof TandemPromoteInput.Type;

export const TandemPromoteResult = Schema.Struct({ promoted: Schema.Boolean });
export type TandemPromoteResult = typeof TandemPromoteResult.Type;

export class DesktopControlUnavailableError extends Schema.TaggedError<DesktopControlUnavailableError>()(
  "DesktopControlUnavailableError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/**
 * How the click finder is doing. `people` counts everyone whose Hub used the shared one in the last
 * minute, and `waiting` the clicks in line; only the TruSphere route reports them. `standIn` says it
 * takes the clicks because the user's own click finder does not answer.
 */
export const DesktopClickFinderStatus = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("online"),
    people: Schema.Int,
    waiting: Schema.Int,
    standIn: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    state: Schema.Literals(["off", "signed-out", "direct", "offline", "unreachable"]),
  }),
]);
export type DesktopClickFinderStatus = typeof DesktopClickFinderStatus.Type;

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

/**
 * General techniques only: facts about one person's Mac never ship in source. Agents add those
 * with `desktop_remember`, and the owner edits all of it in Settings → Tandem.
 */
export const TANDEM_MEMORY_DEFAULT = `## This Mac

## Techniques
- first-click-focus: The first click on an app that isn't in front often only brings it forward. Look again, then click.
- slack-dm: In Slack, the fastest way into a DM is cmd+k, the person's name, then Return.
- hub-thread-search: The Hub's sidebar has a thread search box at the top; typing there is faster than scrolling.
- readable-labels: A label on a platter can be hard to read. Draw rect X Y W H fill #000000, then the label on it.
`;

export const TandemMemoryAbout = Schema.Literals(["this-mac", "technique"]);
export type TandemMemoryAbout = typeof TandemMemoryAbout.Type;

export const DesktopRememberInput = Schema.Struct({
  key: Schema.String.annotate({
    description: "Lowercase id with dashes, such as `browser`. An existing key is replaced.",
  }),
  about: Schema.optional(TandemMemoryAbout).annotate({
    description:
      "`this-mac`: this Mac's apps, displays and the owner's shortcuts. `technique` (default): works on any Mac.",
  }),
  fact: Schema.optional(Schema.String).annotate({
    description: "One sentence, under 300 characters. Omit to remove the entry.",
  }),
});
export type DesktopRememberInput = typeof DesktopRememberInput.Type;

export const DesktopRememberResult = Schema.Struct({
  /** The whole memory after the change. */
  memory: Schema.String,
});
export type DesktopRememberResult = typeof DesktopRememberResult.Type;

/**
 * Ids of messages the Tandem pill writes. MCP tools mint their own ids, so only the pill makes
 * these, and a run that carries one is acting on the user's words.
 */
export const TANDEM_MESSAGE_ID_PREFIX = "desktop-pill:";

/** The agent cursor's look. `named` is the default: an arrow with a "Tandem" tag. */
export const TANDEM_CURSOR_STYLES = ["named", "orb", "reticle", "hybrid"] as const;
export const TandemCursorStyle = Schema.Literals(TANDEM_CURSOR_STYLES);
export type TandemCursorStyle = typeof TandemCursorStyle.Type;

/** The colours Settings offers; any other `#rrggbb` is a custom colour. */
export const TANDEM_CURSOR_PRESETS = [
  { name: "Indigo", hex: "#6366f1" },
  { name: "Ocean", hex: "#0ea5e9" },
  { name: "Emerald", hex: "#10b981" },
  { name: "Coral", hex: "#f43f5e" },
  { name: "Amber", hex: "#f59e0b" },
  { name: "Graphite", hex: "#64748b" },
] as const;
export const TANDEM_CURSOR_DEFAULT_COLOR = "#6366f1";
export const TandemCursorColor = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));

/** Ids of unfinished real-time voice drafts; outward forwarding waits until a non-draft final arrives. */
export const TANDEM_DRAFT_MESSAGE_ID_PREFIX = `${TANDEM_MESSAGE_ID_PREFIX}draft:`;

const TANDEM_TASK_STATUSES = [
  "open",
  "waiting-on-user",
  "waiting-on-thread",
  "done",
  "blocked",
] as const;
export const TandemTaskStatus = Schema.Literals(TANDEM_TASK_STATUSES);
export type TandemTaskStatus = typeof TandemTaskStatus.Type;

export const TandemTask = Schema.Struct({
  id: Schema.String.annotate({ description: "Stable task identifier, e.g. 't-1'." }),
  title: Schema.String.annotate({ description: "Short human-readable task title." }),
  status: TandemTaskStatus.annotate({
    description: "Current task state: open, waiting-on-user, waiting-on-thread, done, or blocked.",
  }),
  revision: Schema.Int.annotate({
    description:
      "Monotonic integer revision starting at 1; pass as expectedRevision to tandem_update_task for safe retries.",
  }),
  note: Schema.optional(Schema.String).annotate({
    description: "Optional short status note or next action.",
  }),
  threadIds: Schema.Array(Schema.String).annotate({
    description: "Linked T3 thread identifiers watched for completion, failure, or input pings.",
  }),
  prLinks: Schema.Array(Schema.String).annotate({
    description: "Linked pull request URLs associated with this task.",
  }),
  createdAt: Schema.String.annotate({
    description:
      "ISO-8601 UTC timestamp when the task was created, e.g. '2026-12-28T20:00:00.000Z'.",
  }),
  updatedAt: Schema.String.annotate({
    description: "ISO-8601 UTC timestamp of the last update, e.g. '2026-12-28T20:05:00.000Z'.",
  }),
});
export type TandemTask = typeof TandemTask.Type;

export const TandemTaskAddInput = Schema.Struct({
  title: Schema.String.annotate({
    description: "Short task title, e.g. 'Ship Tandem task ledger PR'.",
  }),
  status: Schema.optional(TandemTaskStatus).annotate({
    description:
      "Initial status: 'open' (default), 'waiting-on-user', 'waiting-on-thread', 'done', or 'blocked'.",
  }),
  note: Schema.optional(Schema.String).annotate({
    description: "Optional brief status note or next step (under 300 characters).",
  }),
  threadIds: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "Linked T3 thread ids to watch for completion, failure, or user-input pings, e.g. ['thread:project:...'].",
  }),
  prLinks: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "Linked pull request URLs associated with this task, e.g. ['https://github.com/org/repo/pull/123'].",
  }),
  idempotencyKey: Schema.optional(Schema.String).annotate({
    description:
      "Optional caller-supplied deduplication key, e.g. 'create-pr-155'. Retrying with the same key returns the existing task instead of creating a duplicate.",
  }),
});
export type TandemTaskAddInput = typeof TandemTaskAddInput.Type;

export const TandemTaskAddResult = Schema.Struct({
  task: TandemTask.annotate({ description: "The created (or idempotently matched) Tandem task." }),
  deduplicated: Schema.optional(Schema.Boolean).annotate({
    description: "True when an existing task matched idempotencyKey.",
  }),
});
export type TandemTaskAddResult = typeof TandemTaskAddResult.Type;

export const TandemTaskUpdateInput = Schema.Struct({
  id: Schema.String.annotate({
    description: "Task id to update, e.g. 't-1'. Call tandem_list_tasks to see existing ids.",
  }),
  expectedRevision: Schema.optional(Schema.Int).annotate({
    description:
      "The task.revision you last saw. If the task changed since, the call fails with the current revision.",
  }),
  title: Schema.optional(Schema.String).annotate({
    description: "Replacement short task title, e.g. 'Verify Tandem PR #155'.",
  }),
  status: Schema.optional(TandemTaskStatus).annotate({
    description: "New status.",
  }),
  note: Schema.optional(Schema.NullOr(Schema.String)).annotate({
    description: "Updated status note (under 300 characters); pass null to clear the note.",
  }),
  threadIds: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Replaces the task's linked T3 thread ids when provided.",
  }),
  addThreadIds: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Adds linked T3 thread ids.",
  }),
  prLinks: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Replaces the task's linked pull request URLs when provided.",
  }),
  addPrLinks: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Adds linked pull request URLs.",
  }),
  remove: Schema.optional(Schema.Boolean).annotate({
    description: "Set true to permanently delete the task from the ledger.",
  }),
});
export type TandemTaskUpdateInput = typeof TandemTaskUpdateInput.Type;

export const TandemTaskUpdateResult = Schema.Struct({
  task: Schema.optional(TandemTask).annotate({
    description: "Updated task after the write; omitted when removed is true.",
  }),
  removed: Schema.Boolean.annotate({
    description: "True when the task was deleted from the ledger.",
  }),
});
export type TandemTaskUpdateResult = typeof TandemTaskUpdateResult.Type;

export const TandemTaskListInput = Schema.Struct({
  status: Schema.optional(TandemTaskStatus).annotate({
    description: "Only tasks with this status. Omit to return all non-done tasks.",
  }),
  includeDone: Schema.optional(Schema.Boolean).annotate({
    description:
      "When true, include completed ('done') tasks alongside open/waiting/blocked tasks (default false unless status is 'done').",
  }),
  limit: Schema.optional(Schema.Int).annotate({
    description:
      "Maximum number of tasks to return (1–50, default 25) to keep tool output bounded.",
  }),
});
export type TandemTaskListInput = typeof TandemTaskListInput.Type;

export const TandemTaskListResult = Schema.Struct({
  tasks: Schema.Array(TandemTask).annotate({
    description: "Matching tasks ordered oldest waiting-on-user/waiting-on-thread first.",
  }),
  total: Schema.Int.annotate({
    description: "Total matching tasks before applying limit.",
  }),
  truncated: Schema.Boolean.annotate({
    description: "True when more matching tasks exist than returned by limit.",
  }),
});
export type TandemTaskListResult = typeof TandemTaskListResult.Type;

/** The task list as clients read it, with the thread the pill talks to, which shows them. */
export const TandemTasksSnapshot = Schema.Struct({
  ...TandemTaskListResult.fields,
  pillThreadId: Schema.optional(ThreadId),
});
export type TandemTasksSnapshot = typeof TandemTasksSnapshot.Type;

export const TandemShowInput = Schema.Struct({
  title: Schema.String.annotate({
    description: "Short heading shown at the top of the scrollable reader card, e.g. 'PR summary'.",
  }),
  text: Schema.String.annotate({
    description:
      "Full answer text to display in the scrollable reader card on the user's active display (max 16,000 characters; opens scrolled to the top). Pass empty string to dismiss the card.",
  }),
  id: Schema.optional(Schema.String).annotate({
    description:
      "Optional card id, e.g. 'answer-1'. Reusing an id updates the open reader card in place.",
  }),
  idempotencyKey: Schema.optional(Schema.String).annotate({
    description:
      "Optional caller-supplied key for safe retries; maps to the card id when id is omitted so retries update in place.",
  }),
});
export type TandemShowInput = typeof TandemShowInput.Type;

export const TandemShowResult = Schema.Struct({
  shown: Schema.Boolean.annotate({
    description: "True when the reader card is displayed on screen; false when dismissed.",
  }),
  id: Schema.String.annotate({
    description: "Identifier of the reader card that was opened, updated, or dismissed.",
  }),
});
export type TandemShowResult = typeof TandemShowResult.Type;

/**
 * Where Tandem's desktop helper runs, as Node's `process.platform` names the server's OS: the
 * Swift helper on macOS, the Rust one on Windows. Tandem is on by default wherever it runs.
 */
const DESKTOP_CONTROL_PLATFORMS: ReadonlyArray<string> = ["darwin", "win32"];

export const desktopControlRunsOn = (platform: string): boolean =>
  DESKTOP_CONTROL_PLATFORMS.includes(platform);
