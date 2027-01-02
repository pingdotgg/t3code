import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { CuaApplication, CuaHostStatus } from "./cua.ts";
import {
  SurfaceAccessTier,
  SurfaceControlOwner,
  SurfaceGrant,
  SurfaceJournalEntry,
} from "./surface.ts";

export const ComputerBounds = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
export type ComputerBounds = typeof ComputerBounds.Type;

export const ComputerWindow = Schema.Struct({
  windowId: TrimmedNonEmptyString,
  title: Schema.String,
  appName: TrimmedNonEmptyString,
  bundleId: Schema.optionalKey(TrimmedNonEmptyString),
  pid: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  bounds: Schema.optionalKey(ComputerBounds),
  focused: Schema.optionalKey(Schema.Boolean),
  minimized: Schema.optionalKey(Schema.Boolean),
});
export type ComputerWindow = typeof ComputerWindow.Type;

export const ComputerElement = Schema.Struct({
  ref: TrimmedNonEmptyString,
  role: Schema.String,
  label: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  bounds: Schema.optionalKey(ComputerBounds),
  enabled: Schema.optionalKey(Schema.Boolean),
  focused: Schema.optionalKey(Schema.Boolean),
});
export type ComputerElement = typeof ComputerElement.Type;

export const ComputerCaptureDiagnostic = Schema.Literals([
  "ok",
  "occluded_uncomposited",
  "locked_screen",
  "permission_denied",
  "unavailable",
]);
export type ComputerCaptureDiagnostic = typeof ComputerCaptureDiagnostic.Type;

export const ComputerKeyModifier = Schema.Literals(["cmd", "ctrl", "alt", "shift"]);
export type ComputerKeyModifier = typeof ComputerKeyModifier.Type;

export const ComputerMouseButton = Schema.Literals(["left", "right", "middle"]);
export type ComputerMouseButton = typeof ComputerMouseButton.Type;

export const ComputerActionItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("click"),
    ref: Schema.optionalKey(TrimmedNonEmptyString),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
    button: Schema.optionalKey(ComputerMouseButton),
    clicks: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
    /** Held during the click, such as cmd to add to a selection. */
    modifiers: Schema.optionalKey(Schema.Array(ComputerKeyModifier)),
  }),
  Schema.Struct({
    kind: Schema.Literal("move"),
    x: Schema.Finite,
    y: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal("drag"),
    fromX: Schema.Finite,
    fromY: Schema.Finite,
    toX: Schema.Finite,
    toY: Schema.Finite,
    /** Drops in another window. toX and toY are then pixels of that window's screenshot. */
    toWindowId: Schema.optionalKey(TrimmedNonEmptyString),
    modifiers: Schema.optionalKey(Schema.Array(ComputerKeyModifier)),
  }),
  Schema.Struct({
    kind: Schema.Literal("type"),
    text: Schema.String,
    ref: Schema.optionalKey(TrimmedNonEmptyString),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
    /** Replace the field's text instead of inserting at the caret. */
    clear: Schema.optionalKey(Schema.Boolean),
    submit: Schema.optionalKey(Schema.Boolean),
  }),
  /** Sets a slider, stepper, date picker or pop-up menu by ref, in the background. */
  Schema.Struct({
    kind: Schema.Literal("set"),
    ref: TrimmedNonEmptyString,
    value: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    key: TrimmedNonEmptyString,
    modifiers: Schema.optionalKey(Schema.Array(ComputerKeyModifier)),
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    deltaX: Schema.optionalKey(Schema.Finite),
    deltaY: Schema.Finite,
    ref: Schema.optionalKey(TrimmedNonEmptyString),
    x: Schema.optionalKey(Schema.Finite),
    y: Schema.optionalKey(Schema.Finite),
  }),
  Schema.Struct({
    kind: Schema.Literal("wait"),
    ms: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })),
  }),
]);
export type ComputerActionItem = typeof ComputerActionItem.Type;

export const ComputerControlState = Schema.Struct({
  controller: SurfaceControlOwner,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  pausedByHandoff: Schema.Boolean,
  pausedBy: Schema.optionalKey(Schema.Literals(["agent", "user"])),
  handoffReason: Schema.optionalKey(Schema.String),
  activeThreadId: Schema.optionalKey(ThreadId),
  activeApp: Schema.optionalKey(Schema.String),
  activeWindowId: Schema.optionalKey(Schema.String),
  activeWindowTitle: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
});
export type ComputerControlState = typeof ComputerControlState.Type;

export const ComputerApprovalRequest = Schema.Struct({
  approvalId: TrimmedNonEmptyString,
  kind: Schema.optionalKey(Schema.Literals(["access", "resume"])),
  threadId: Schema.optionalKey(ThreadId),
  /** The linked machine's thread that asks. Set instead of `threadId`. */
  requester: Schema.optionalKey(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  ),
  target: TrimmedNonEmptyString,
  appName: TrimmedNonEmptyString,
  tier: SurfaceAccessTier,
  actionSummary: Schema.String,
  createdAt: Schema.String,
});
export type ComputerApprovalRequest = typeof ComputerApprovalRequest.Type;

export const ComputerStateSnapshot = Schema.Struct({
  enabled: Schema.Boolean,
  host: CuaHostStatus,
  control: ComputerControlState,
  windows: Schema.Array(ComputerWindow),
  apps: Schema.Array(CuaApplication),
  pendingApprovals: Schema.Array(ComputerApprovalRequest),
  grants: Schema.Array(SurfaceGrant),
  recentJournal: Schema.Array(SurfaceJournalEntry),
  updatedAt: Schema.String,
});
export type ComputerStateSnapshot = typeof ComputerStateSnapshot.Type;

export const ComputerEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: ComputerStateSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("controlChanged"),
    control: ComputerControlState,
  }),
  Schema.Struct({
    type: Schema.Literal("hostChanged"),
    enabled: Schema.Boolean,
    host: CuaHostStatus,
  }),
  Schema.Struct({
    type: Schema.Literal("approvalsChanged"),
    pendingApprovals: Schema.Array(ComputerApprovalRequest),
  }),
  Schema.Struct({
    type: Schema.Literal("grantsChanged"),
    grants: Schema.Array(SurfaceGrant),
  }),
  Schema.Struct({
    type: Schema.Literal("journalEntry"),
    entry: SurfaceJournalEntry,
  }),
]);
export type ComputerEvent = typeof ComputerEvent.Type;

export const ComputerControlAction = Schema.Literals([
  "take",
  "release",
  "stop",
  "pause",
  "resume",
  "watch",
  "dismiss",
]);
export type ComputerControlAction = typeof ComputerControlAction.Type;

export const ComputerControlInput = Schema.Struct({
  action: ComputerControlAction,
  reason: Schema.optionalKey(Schema.String),
  app: Schema.optionalKey(TrimmedNonEmptyString),
  windowId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ComputerControlInput = typeof ComputerControlInput.Type;

export const ComputerApprovalDecision = Schema.Literals([
  "allow-once",
  "allow-thread",
  "allow-always",
  "deny",
]);
export type ComputerApprovalDecision = typeof ComputerApprovalDecision.Type;

export const ComputerResolveApprovalInput = Schema.Struct({
  approvalId: TrimmedNonEmptyString,
  decision: ComputerApprovalDecision,
});
export type ComputerResolveApprovalInput = typeof ComputerResolveApprovalInput.Type;

export const ComputerInstallInput = Schema.Struct({
  reinstall: Schema.optionalKey(Schema.Boolean),
});
export type ComputerInstallInput = typeof ComputerInstallInput.Type;

export const ComputerInputEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pointerDown"),
    x: Schema.Number,
    y: Schema.Number,
    button: Schema.optionalKey(ComputerMouseButton),
    clicks: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.Literal("pointerUp"),
    x: Schema.Number,
    y: Schema.Number,
    button: Schema.optionalKey(ComputerMouseButton),
  }),
  Schema.Struct({
    kind: Schema.Literal("pointerMove"),
    x: Schema.Number,
    y: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("drag"),
    fromX: Schema.Number,
    fromY: Schema.Number,
    toX: Schema.Number,
    toY: Schema.Number,
    button: Schema.optionalKey(ComputerMouseButton),
  }),
  Schema.Struct({
    kind: Schema.Literal("wheel"),
    x: Schema.Number,
    y: Schema.Number,
    deltaX: Schema.Number,
    deltaY: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    key: TrimmedNonEmptyString,
    modifiers: Schema.optionalKey(Schema.Array(ComputerKeyModifier)),
  }),
  Schema.Struct({
    kind: Schema.Literal("text"),
    text: Schema.String,
  }),
]);
export type ComputerInputEvent = typeof ComputerInputEvent.Type;

export class ComputerControlError extends Schema.TaggedError<ComputerControlError>()(
  "ComputerControlError",
  {
    code: Schema.Literals([
      "disabled",
      "unavailable",
      "permission-denied",
      "policy-denied",
      "approval-denied",
      "control-interrupted",
      "background-unavailable",
      "timeout",
      "invalid-input",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const GENERIC_APP_ID_SEGMENTS = new Set([
  "app",
  "application",
  "browser",
  "client",
  "desktop",
  "gui",
  "main",
]);

export function looksLikeReverseDnsAppId(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.includes(" ")) return false;
  const parts = trimmed.split(".");
  if (parts.length < 2) return false;
  const first = parts[0]?.toLowerCase() ?? "";
  return (
    parts.every((part) => /^[a-z0-9_-]+$/i.test(part)) &&
    (parts.length >= 3 ||
      /^(com|org|net|io|md|app|dev|me|de|eu|nl|be|co|gg|ai|tv|sh|im|ch|uk|fr|jp|cc)$/.test(first))
  );
}

/** Turns reverse-DNS / executable IDs (e.g. `md.obsidian.Obsidian`, `org.mozilla.firefox`) into clean display names. */
export function formatCleanAppName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const stripped = trimmed.replace(/\.(desktop|app|exe)$/i, "");
  let candidate = stripped;
  if (looksLikeReverseDnsAppId(stripped)) {
    const parts = stripped.split(".").filter(Boolean);
    const last = parts[parts.length - 1] ?? stripped;
    if (parts.length >= 3 && GENERIC_APP_ID_SEGMENTS.has(last.toLowerCase())) {
      candidate = parts[parts.length - 2] ?? last;
    } else {
      candidate = last;
    }
  } else if (candidate.includes(" ")) {
    return candidate;
  }
  if (/[-_]/.test(candidate)) {
    return candidate
      .split(/[-_]+/)
      .filter(Boolean)
      .map((word) =>
        word === word.toLowerCase() ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word,
      )
      .join(" ");
  }
  if (candidate === candidate.toLowerCase()) {
    return `${candidate.charAt(0).toUpperCase()}${candidate.slice(1)}`;
  }
  return candidate;
}
