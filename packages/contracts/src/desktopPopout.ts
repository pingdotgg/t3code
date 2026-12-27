import * as Schema from "effect/Schema";

const PopoutPreviewTabIdSchema = Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty());

export const DesktopPopoutWindowKindSchema = Schema.Literals(["right-panel", "terminal-drawer"]);
export type DesktopPopoutWindowKind = typeof DesktopPopoutWindowKindSchema.Type;

export const DesktopChildWindowRevealInputSchema = Schema.Struct({
  frameName: Schema.String.check(
    Schema.isTrimmed(),
    Schema.isNonEmpty(),
    Schema.isMaxLength(512),
    Schema.isPattern(/^git-history-/),
  ),
});
export type DesktopChildWindowRevealInput = typeof DesktopChildWindowRevealInputSchema.Type;

export const DesktopPopoutFocusTargetSchema = Schema.Literals([
  "main",
  "right-panel",
  "terminal-drawer",
]);
export type DesktopPopoutFocusTarget = typeof DesktopPopoutFocusTargetSchema.Type;

export const DesktopPopoutStartupRestoreStatusSchema = Schema.Literals([
  "none",
  "restore",
  "fallback-inline",
]);
export type DesktopPopoutStartupRestoreStatus = typeof DesktopPopoutStartupRestoreStatusSchema.Type;

export const DesktopPopoutWindowsStartupStateSchema = Schema.Struct({
  rightPanel: DesktopPopoutStartupRestoreStatusSchema,
  terminalDrawer: DesktopPopoutStartupRestoreStatusSchema,
});
export type DesktopPopoutWindowsStartupState = typeof DesktopPopoutWindowsStartupStateSchema.Type;

export const DesktopPopoutSetOpenInputSchema = Schema.Struct({
  kind: DesktopPopoutWindowKindSchema,
  open: Schema.Boolean,
});
export type DesktopPopoutSetOpenInput = typeof DesktopPopoutSetOpenInputSchema.Type;

export const DesktopPopoutBrowserStreamInputSchema = Schema.Struct({
  tabId: PopoutPreviewTabIdSchema,
  active: Schema.Boolean,
});
export type DesktopPopoutBrowserStreamInput = typeof DesktopPopoutBrowserStreamInputSchema.Type;

export const DesktopPopoutInputModifierSchema = Schema.Literals([
  "shift",
  "control",
  "ctrl",
  "alt",
  "meta",
  "cmd",
  "leftbuttondown",
  "middlebuttondown",
  "rightbuttondown",
  "isautorepeat",
]);
export type DesktopPopoutInputModifier = typeof DesktopPopoutInputModifierSchema.Type;

export const DesktopPopoutBrowserInputEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("mouse"),
    action: Schema.Literals(["mouseDown", "mouseUp", "mouseMove", "mouseEnter", "mouseLeave"]),
    x: Schema.Number,
    y: Schema.Number,
    button: Schema.optional(Schema.Literals(["left", "middle", "right"])),
    clickCount: Schema.optional(Schema.Int),
    modifiers: Schema.optional(Schema.Array(DesktopPopoutInputModifierSchema)),
  }),
  Schema.Struct({
    type: Schema.Literal("wheel"),
    x: Schema.Number,
    y: Schema.Number,
    deltaX: Schema.Number,
    deltaY: Schema.Number,
    modifiers: Schema.optional(Schema.Array(DesktopPopoutInputModifierSchema)),
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    action: Schema.Literals(["rawKeyDown", "char", "keyUp"]),
    keyCode: Schema.String.check(Schema.isMaxLength(64)),
    modifiers: Schema.optional(Schema.Array(DesktopPopoutInputModifierSchema)),
  }),
  Schema.Struct({
    type: Schema.Literal("paste"),
    text: Schema.String.check(Schema.isMaxLength(1_000_000)),
  }),
  Schema.Struct({
    type: Schema.Literal("edit"),
    command: Schema.Literals(["copy", "cut", "selectAll"]),
  }),
]);
export type DesktopPopoutBrowserInputEvent = typeof DesktopPopoutBrowserInputEventSchema.Type;

export const DesktopPopoutBrowserSendInputSchema = Schema.Struct({
  tabId: PopoutPreviewTabIdSchema,
  input: DesktopPopoutBrowserInputEventSchema,
});
export type DesktopPopoutBrowserSendInput = typeof DesktopPopoutBrowserSendInputSchema.Type;

export interface DesktopPopoutBrowserFrameEvent {
  readonly tabId: string;
  readonly jpeg: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface DesktopPopoutWindowsBridge {
  consumeStartupState: () => Promise<DesktopPopoutWindowsStartupState>;
  setOpen: (kind: DesktopPopoutWindowKind, open: boolean) => Promise<void>;
  focus: (target: DesktopPopoutFocusTarget) => Promise<boolean>;
  setBrowserStream: (tabId: string, active: boolean) => Promise<void>;
  sendBrowserInput: (tabId: string, input: DesktopPopoutBrowserInputEvent) => Promise<void>;
  onBrowserFrame: (listener: (frame: DesktopPopoutBrowserFrameEvent) => void) => () => void;
}
