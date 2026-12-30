/**
 * Tandem's core tools: screen, window and browser tab access by name instead of by pixel
 * (docs/internals/23_tandem-core-tools.md). Every property carries a description, since these
 * schemas are what agents read.
 */
import * as Schema from "effect/Schema";

const text = (description: string) => Schema.String.annotate({ description });
const flag = (description: string) => Schema.Boolean.annotate({ description });
const integer = (description: string) => Schema.Int.annotate({ description });
const nullableText = (description: string) =>
  Schema.NullOr(Schema.String).annotate({ description });

export const TANDEM_WINDOW_LIMIT = { default: 30, max: 50 } as const;
export const TANDEM_ELEMENT_LIMIT = { default: 40, max: 80 } as const;
export const TANDEM_TAB_LIMIT = { default: 30, max: 50 } as const;
export const TANDEM_WAIT_MS = { default: 3_000, max: 10_000 } as const;

const limit = (noun: string, bounds: { readonly default: number; readonly max: number }) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: bounds.max })).annotate({
    description: `Most ${noun} to return, 1-${bounds.max} (default ${bounds.default}), e.g. 10.`,
  });

const IdempotencyKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate(
  {
    description:
      'Your own id for this action, e.g. "tile-left-1". A retry with the same key and arguments returns the first result without acting again.',
  },
);

const Bounds = Schema.Struct({
  x: integer("Left edge in global display points; negative left of the main display, e.g. -3440."),
  y: integer("Top edge in global display points, e.g. 25."),
  width: integer("Width in points, e.g. 1720."),
  height: integer("Height in points, e.g. 1415."),
});
export type TandemBounds = typeof Bounds.Type;

const Display = Schema.Struct({
  id: integer("macOS display id, used as `displayId` by the tandem tools, e.g. 2."),
  index: Schema.optionalKey(
    integer(
      "What desktop_observe and desktop_act take as `display`, e.g. 0; never use `id` there.",
    ),
  ),
  name: text('Display name, e.g. "LG ULTRAWIDE".'),
  bounds: Bounds.annotate({ description: "The display's rectangle in global points." }),
  main: flag("True for the main display."),
  hasPointer: flag("True when the user's pointer is on this display."),
  hasFrontmostWindow: flag("True when the frontmost window is mostly on this display."),
  hasHub: flag("True when a window of The Hub is on this display."),
});

const Window = Schema.Struct({
  windowId: integer("Window id for tandem_manage_window, e.g. 4132."),
  app: text('App that owns the window, e.g. "Brave Browser".'),
  title: text('Window title, e.g. "Inbox - Gmail"; empty when it has none.'),
  displayId: integer("Display holding most of the window, e.g. 2."),
  bounds: Bounds.annotate({ description: "The window's rectangle in global points." }),
  minimized: flag("True when the window is in the Dock."),
  frontmost: flag("True for the focused window of the frontmost app."),
});
export type TandemWindow = typeof Window.Type;

const Element = Schema.Struct({
  elementId: text('Short-lived id for tandem_act_element, e.g. "e-12".'),
  role: text('Accessibility role without "AX", e.g. "Button" or "TextField".'),
  label: text('Title or description, e.g. "Send"; empty when it has none.'),
  frame: Bounds.annotate({ description: "The element's rectangle in global points." }),
  enabled: flag("False when the control is greyed out."),
});
export type TandemElement = typeof Element.Type;

const Dialog = Schema.Struct({
  app: text('App showing the dialog, e.g. "TextEdit".'),
  kind: Schema.Literals(["sheet", "dialog", "alert", "permission", "save"]).annotate({
    description: 'What sort of prompt it is, e.g. "save".',
  }),
  title: text("Dialog title; empty when it has none."),
  message: text('Its visible text, e.g. "Do you want to keep this document?".'),
  displayId: integer("Display the dialog is on, e.g. 1."),
  buttons: Schema.Array(
    Schema.Struct({
      elementId: text('Id to pass to tandem_act_element, e.g. "e-3".'),
      label: text('Button text, e.g. "Allow".'),
    }),
  ).annotate({ description: "The dialog's buttons, at most 12." }),
});

export const TandemReadScreenInput = Schema.Struct({
  limit: Schema.optional(limit("elements", TANDEM_ELEMENT_LIMIT)),
  includeScreenshot: Schema.optional(
    flag(
      "Also return a JPEG of the active display (default false). Ask only when text is not enough.",
    ),
  ),
});
export type TandemReadScreenInput = typeof TandemReadScreenInput.Type;

/** The result without the image bytes: what the tool's output schema declares. */
export const TandemReadScreenResult = Schema.Struct({
  activeDisplay: Display.annotate({ description: "The display with the frontmost window." }),
  displays: Schema.Array(Display).annotate({ description: "Every connected display." }),
  frontmostApp: nullableText('Frontmost app, e.g. "Brave Browser"; null when unknown.'),
  windowTitle: nullableText('Focused window title, e.g. "Inbox - Gmail"; null without one.'),
  url: nullableText(
    'Active tab URL when Brave, Chrome or Safari is in front, e.g. "https://a.example/".',
  ),
  focusedField: Schema.NullOr(
    Schema.Struct({
      role: text('Role of the focused element, e.g. "TextArea".'),
      label: text('Its title or placeholder, e.g. "Message"; may be empty.'),
      value: text("Start of its current value, at most 120 characters."),
    }),
  ).annotate({ description: "What has keyboard focus; null when nothing does." }),
  openDialogs: Schema.Array(Dialog).annotate({
    description: "Sheets, alerts, permission and save prompts on any display, at most 10.",
  }),
  windows: Schema.Array(Window).annotate({ description: "Windows across displays, at most 20." }),
  windowsTotal: integer("Windows found before the cap, e.g. 34."),
  elements: Schema.Array(Element).annotate({
    description: "Clickable and focusable elements of the frontmost app, dialogs first.",
  }),
  truncated: flag("True when more elements or windows exist than were returned."),
  screenshot: Schema.optionalKey(
    Schema.Struct({
      mimeType: text('Always "image/jpeg".'),
      width: integer("Image width in pixels, e.g. 1568."),
      height: integer("Image height in pixels, e.g. 656."),
    }).annotate({ description: "The attached image of the active display, when asked for." }),
  ),
});
export type TandemReadScreenResult = typeof TandemReadScreenResult.Type;

/** What the handler returns: `data` leaves the result as an image block. */
export const TandemReadScreenOutput = Schema.Struct({
  ...TandemReadScreenResult.fields,
  screenshot: Schema.optionalKey(
    Schema.Struct({
      mimeType: Schema.Literal("image/jpeg").annotate({ description: "Image type." }),
      data: text("The JPEG, base64."),
      width: integer("Image width in pixels, e.g. 1568."),
      height: integer("Image height in pixels, e.g. 656."),
    }).annotate({ description: "The active display, when includeScreenshot was true." }),
  ),
});
export type TandemReadScreenOutput = typeof TandemReadScreenOutput.Type;

export const TandemActElementInput = Schema.Struct({
  action: Schema.Literals(["press", "focus", "set_value", "dialog_button"]).annotate({
    description:
      'press clicks it, focus gives it keyboard focus, set_value replaces its text, dialog_button presses a button of an open dialog. E.g. "press".',
  }),
  elementId: Schema.optional(text('Id from tandem_read_screen, e.g. "e-12".')),
  targetName: Schema.optional(
    text('Instead of elementId: the element\'s label, matched without case, e.g. "Send".'),
  ),
  role: Schema.optional(text('Narrows targetName to a role, e.g. "Button".')),
  value: Schema.optional(text('New text for set_value, e.g. "Hello".')),
  waitFor: Schema.optional(
    Schema.Struct({
      text: Schema.optional(text('Text that should appear in the front window, e.g. "Sent".')),
      windowTitle: Schema.optional(text('Text the window title should contain, e.g. "Inbox".')),
      dialogGone: Schema.optional(flag("Wait until no dialog is open, e.g. true.")),
      timeoutMs: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: TANDEM_WAIT_MS.max })).annotate({
          description: `How long to wait, 0-${TANDEM_WAIT_MS.max} ms (default ${TANDEM_WAIT_MS.default}).`,
        }),
      ),
    }).annotate({ description: "What to wait for after acting; every given condition must hold." }),
  ),
  idempotencyKey: Schema.optional(IdempotencyKey),
});
export type TandemActElementInput = typeof TandemActElementInput.Type;

const replayed = Schema.optionalKey(
  flag("True when this is the stored result of an earlier call with the same idempotencyKey."),
);

export const TandemActElementResult = Schema.Struct({
  ok: flag("True when the action was delivered."),
  actedElement: Schema.Struct({
    elementId: text('Id of the element acted on, e.g. "e-12".'),
    role: text('Its role, e.g. "Button".'),
    label: text('Its label, e.g. "Send".'),
  }).annotate({ description: "The element that was acted on." }),
  waitMatched: Schema.NullOr(Schema.Boolean).annotate({
    description: "Whether waitFor came true in time; null without waitFor.",
  }),
  changedSummary: text('What changed, e.g. "Window title changed to \\"Sent\\"."'),
  replayed,
});
export type TandemActElementResult = typeof TandemActElementResult.Type;

export const TandemListWindowsInput = Schema.Struct({
  app: Schema.optional(text('Only this app, matched without case, e.g. "Brave Browser".')),
  displayId: Schema.optional(integer("Only windows on this display, e.g. 2.")),
  limit: Schema.optional(limit("windows", TANDEM_WINDOW_LIMIT)),
});
export type TandemListWindowsInput = typeof TandemListWindowsInput.Type;

export const TandemListWindowsResult = Schema.Struct({
  windows: Schema.Array(Window).annotate({ description: "Matching windows, front to back." }),
  total: integer("Matching windows before the limit, e.g. 12."),
  truncated: flag("True when the limit cut the list."),
});
export type TandemListWindowsResult = typeof TandemListWindowsResult.Type;

export const TandemManageWindowInput = Schema.Struct({
  action: Schema.Literals([
    "focus",
    "move",
    "resize",
    "tile_left",
    "tile_right",
    "maximize",
    "switch_space",
  ]).annotate({
    description:
      'What to do, e.g. "tile_left". switch_space moves one desktop space and needs spaceDirection.',
  }),
  windowId: Schema.optional(integer("Window from tandem_list_windows, e.g. 4132.")),
  app: Schema.optional(text('Instead of windowId: the owning app, e.g. "Brave Browser".')),
  titleContains: Schema.optional(text('Narrows app to a window title, e.g. "Gmail".')),
  displayId: Schema.optional(integer("Target display for move and tiling, e.g. 2.")),
  bounds: Schema.optional(
    Schema.Struct({
      x: Schema.optional(integer("Left edge in global points, e.g. -3440.")),
      y: Schema.optional(integer("Top edge in global points, e.g. 25.")),
      width: Schema.optional(integer("Width in points, e.g. 1200.")),
      height: Schema.optional(integer("Height in points, e.g. 900.")),
    }).annotate({
      description: "New position for move (x, y) or size for resize (width, height).",
    }),
  ),
  spaceDirection: Schema.optional(
    Schema.Literals(["left", "right"]).annotate({
      description: 'Which way switch_space goes, e.g. "right".',
    }),
  ),
  idempotencyKey: Schema.optional(IdempotencyKey),
});
export type TandemManageWindowInput = typeof TandemManageWindowInput.Type;

export const TandemManageWindowResult = Schema.Struct({
  ok: flag("True when the action was delivered."),
  window: Schema.NullOr(Window).annotate({
    description: "The window after the change; null for switch_space.",
  }),
  replayed,
});
export type TandemManageWindowResult = typeof TandemManageWindowResult.Type;

export const TandemBrowser = Schema.Literals(["brave", "chrome", "safari"]);
export type TandemBrowser = typeof TandemBrowser.Type;

const browser = TandemBrowser.annotate({ description: 'Which browser, e.g. "brave".' });

const Tab = Schema.Struct({
  windowIndex: integer("Browser window, 1 is frontmost, e.g. 1."),
  tabIndex: integer("Tab position in that window from 1, e.g. 3."),
  title: text('Tab title, e.g. "Pull requests".'),
  url: text('Tab URL, e.g. "https://github.com/pulls".'),
  active: flag("True for the tab showing in its window."),
});
export type TandemTab = typeof Tab.Type;

export const TandemListTabsInput = Schema.Struct({
  browser: Schema.optional(
    TandemBrowser.annotate({
      description: 'Which browser; left out, a running one is picked, e.g. "chrome".',
    }),
  ),
  query: Schema.optional(text('Only tabs whose title or URL contain this, e.g. "github".')),
  limit: Schema.optional(limit("tabs", TANDEM_TAB_LIMIT)),
});
export type TandemListTabsInput = typeof TandemListTabsInput.Type;

export const TandemListTabsResult = Schema.Struct({
  browser,
  tabs: Schema.Array(Tab).annotate({ description: "Matching tabs, window by window." }),
  total: integer("Matching tabs before the limit, e.g. 71."),
  truncated: flag("True when the limit cut the list."),
});
export type TandemListTabsResult = typeof TandemListTabsResult.Type;

export const TandemManageTabInput = Schema.Struct({
  action: Schema.Literals(["open", "close", "activate", "navigate"]).annotate({
    description: 'What to do, e.g. "activate". close and activate need both indexes.',
  }),
  browser,
  url: Schema.optional(text('For open and navigate, e.g. "https://example.com/".')),
  windowIndex: Schema.optional(integer("Window from tandem_list_tabs, e.g. 1.")),
  tabIndex: Schema.optional(integer("Tab from tandem_list_tabs, e.g. 3.")),
  idempotencyKey: Schema.optional(IdempotencyKey),
});
export type TandemManageTabInput = typeof TandemManageTabInput.Type;

export const TandemManageTabResult = Schema.Struct({
  ok: flag("True when the action was delivered."),
  browser,
  tab: Schema.NullOr(Tab).annotate({
    description: "The opened, activated or navigated tab; null after close.",
  }),
  replayed,
});
export type TandemManageTabResult = typeof TandemManageTabResult.Type;

/** A core tool call that failed; `reason` says what went wrong and which tool to call next. */
export class TandemToolError extends Schema.TaggedError<TandemToolError>()("TandemToolError", {
  code: Schema.String.annotate({ description: 'Short failure code, e.g. "not-found".' }),
  reason: Schema.String.annotate({ description: "What went wrong and what to call next." }),
}) {
  override get message(): string {
    return this.reason;
  }
}
