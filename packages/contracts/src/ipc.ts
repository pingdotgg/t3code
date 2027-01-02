import * as Schema from "effect/Schema";
import {
  SonyAction,
  SonySpeakerAddress,
  SonyDevices,
  SonyPlaybackAction,
} from "./sonyHomeTheater.ts";
import type { DatabaseMigrationProgress } from "./server.ts";
import type { PreviewCaptureFailureEncoded } from "./previewCapture.ts";

import { SnapShotSource } from "./chatAttachment.ts";
import { EnvironmentId, PortSchema, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BrowserProfileId } from "./browserProfile.ts";
import type {
  BrowserImportResult,
  BrowserImportSource,
  BrowserImportSourceId,
} from "./browserImport.ts";
import { AuthAccessTokenResult, AuthSessionState } from "./auth.ts";
import { AdvertisedEndpoint } from "./remoteAccess.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { type ClientSettings, type QuitConfirmationMode, SnapShotShortcut } from "./settings.ts";
import type { EditorId } from "./editor.ts";
import { KeybindingShortcut, type PreviewForwardedShortcut } from "./keybindings.ts";

import type {
  DesktopAppActivationRequest,
  DesktopAppActivationResponse,
} from "./desktopAppActivation.ts";

export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  detail?: string;
  destructive?: boolean;
  disabled?: boolean;
  header?: boolean;
  icon?: string;
  /** PNG data URL; takes precedence over `icon`. */
  iconImage?: string;
  separatorBefore?: boolean;
  checked?: boolean;
  children?: readonly ContextMenuItem<T>[];
}

export type QuitShortcutHintEvent =
  | { readonly state: "down"; readonly mode: Exclude<QuitConfirmationMode, "direct"> }
  | { readonly state: "up" };

/** A menu opened from the keyboard focuses its first item, which moves a screen reader into it. */
export type ContextMenuSource = "mouse" | "keyboard";

export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "manual"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopRuntimeArch = "arm64" | "x64" | "other";
export type DesktopTheme = "light" | "dark" | "system";
export type DesktopUpdateChannel = "latest" | "nightly";
export type DesktopAppStageLabel = "Alpha" | "Beta" | "Dev" | "Nightly";

export const DesktopUpdateStatusSchema = Schema.Literals([
  "disabled",
  "idle",
  "checking",
  "up-to-date",
  "available",
  "manual",
  "downloading",
  "downloaded",
  "error",
]);
export const DesktopRuntimeArchSchema = Schema.Literals(["arm64", "x64", "other"]);
const DesktopWindowButtonSchema = Schema.Literals(["minimize", "maximize", "close"]);
export type DesktopWindowButton = typeof DesktopWindowButtonSchema.Type;
export const DesktopWindowControlSchema = Schema.Union([
  DesktopWindowButtonSchema,
  Schema.Literal("isMaximized"),
]);
export type DesktopWindowControl = typeof DesktopWindowControlSchema.Type;
const DesktopWindowButtonLayoutSchema = Schema.Struct({
  left: Schema.Array(DesktopWindowButtonSchema),
  right: Schema.Array(DesktopWindowButtonSchema),
});
export type DesktopWindowButtonLayout = typeof DesktopWindowButtonLayoutSchema.Type;
export const DesktopWindowChromeSchema = Schema.Struct({
  buttonLayout: Schema.NullOr(DesktopWindowButtonLayoutSchema),
  // null means this desktop cannot blur the window.
  translucent: Schema.NullOr(Schema.Boolean),
});
export type DesktopWindowChrome = typeof DesktopWindowChromeSchema.Type;
export const DesktopThemeSchema = Schema.Literals(["light", "dark", "system"]);
export const DesktopUpdateChannelSchema = Schema.Literals(["latest", "nightly"]);
export const DesktopAppStageLabelSchema = Schema.Literals(["Alpha", "Beta", "Dev", "Nightly"]);

export interface DesktopAppBranding {
  baseName: string;
  stageLabel: DesktopAppStageLabel;
  displayName: string;
}

export const DesktopAppBrandingSchema = Schema.Struct({
  baseName: Schema.String,
  stageLabel: DesktopAppStageLabelSchema,
  displayName: Schema.String,
});

export const DesktopSnapShotMode = Schema.Literals(["direct", "portal", "unavailable"]);
export type DesktopSnapShotMode = typeof DesktopSnapShotMode.Type;

export const DesktopCaptureExtensionState = Schema.Struct({
  status: Schema.Literals([
    "not-installed",
    "disabled",
    "enabled",
    "restart-required",
    "update-required",
    "extensions-disabled",
    "unsupported",
    "error",
  ]),
  message: Schema.String,
});
export type DesktopCaptureExtensionState = typeof DesktopCaptureExtensionState.Type;

export const DesktopCaptureHelperState = Schema.Struct({
  status: Schema.Literals(["not-installed", "update-required", "ready", "error"]),
  message: Schema.String,
  feedbackAvailable: Schema.optional(Schema.Boolean),
});
export type DesktopCaptureHelperState = typeof DesktopCaptureHelperState.Type;

export const DesktopSnapShotSetupAction = Schema.Literals([
  "install-extension",
  "enable-extension",
  "disable-extension",
  "install-kde-helper",
  "remove-kde-helper",
  "install-hyprland-helper",
  "remove-hyprland-helper",
  "test-mac-capture",
  "allow-screen-recording",
  "allow-accessibility",
  "retry-shortcut",
]);
export type DesktopSnapShotSetupAction = typeof DesktopSnapShotSetupAction.Type;

export const DesktopCaptureConfigRequest = Schema.Struct({
  operation: Schema.Literals(["install", "remove"]),
  chooseFile: Schema.Boolean,
  shortcut: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
});
export type DesktopCaptureConfigRequest = typeof DesktopCaptureConfigRequest.Type;

export const DesktopCaptureConfigPreview = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  resolvedPath: Schema.String,
  before: Schema.String,
  after: Schema.String,
  shortcut: Schema.String,
  operation: Schema.Literals(["install", "remove"]),
});
export type DesktopCaptureConfigPreview = typeof DesktopCaptureConfigPreview.Type;

export const DesktopCaptureConfigApplied = Schema.Struct({
  backupPath: Schema.NullOr(Schema.String),
  warning: Schema.NullOr(Schema.String),
});
export type DesktopCaptureConfigApplied = typeof DesktopCaptureConfigApplied.Type;

export const DesktopSnapShotState = Schema.Struct({
  mode: DesktopSnapShotMode,
  windows: Schema.optional(Schema.Boolean),
  linuxDesktop: Schema.optional(Schema.Literals(["gnome", "kde", "niri", "hyprland"])),
  linuxBackend: Schema.optional(
    Schema.Literals(["screenshot-portal", "gnome-extension", "niri", "kde", "hyprland", "picker"]),
  ),
  linuxFeedbackAvailable: Schema.optional(Schema.Boolean),
  shortcut: SnapShotShortcut,
  shortcutRegistered: Schema.Boolean,
  shortcutPending: Schema.optional(Schema.Boolean),
  shortcutCanRetry: Schema.optional(Schema.Boolean),
  shortcutLabel: Schema.optional(Schema.String),
  shortcutMessage: Schema.NullOr(Schema.String),
  shortcutBinding: Schema.optional(Schema.String),
  shortcutConfigPath: Schema.optional(Schema.String),
  shortcutActionRegistered: Schema.optional(Schema.Boolean),
  gnomeExtension: Schema.optional(DesktopCaptureExtensionState),
  kdeHelper: Schema.optional(DesktopCaptureHelperState),
  hyprlandHelper: Schema.optional(DesktopCaptureHelperState),
  macPermissions: Schema.optional(
    Schema.Struct({ screenRecording: Schema.Boolean, accessibility: Schema.Boolean }),
  ),
  shortcutVerified: Schema.optional(Schema.Boolean),
  message: Schema.NullOr(Schema.String),
});
export type DesktopSnapShotState = typeof DesktopSnapShotState.Type;

export const DesktopSnapShotShortcutAvailability = Schema.Struct({
  available: Schema.Boolean,
  message: Schema.NullOr(Schema.String),
});
export type DesktopSnapShotShortcutAvailability = typeof DesktopSnapShotShortcutAvailability.Type;

export const DesktopSnapShotId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-f0-9-]+$/i),
);
export type DesktopSnapShotId = typeof DesktopSnapShotId.Type;

/** `id` is absent for failures before a capture exists. */
export const DesktopSnapShotEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("requested"), id: DesktopSnapShotId }),
  Schema.Struct({ type: Schema.Literal("started"), id: DesktopSnapShotId }),
  Schema.Struct({ type: Schema.Literal("ready"), id: DesktopSnapShotId }),
  Schema.Struct({ type: Schema.Literal("failed"), id: Schema.optional(DesktopSnapShotId) }),
  Schema.Struct({ type: Schema.Literal("shortcut-changed") }),
]);
export type DesktopSnapShotEvent = typeof DesktopSnapShotEvent.Type;

export const DesktopPendingSnapShot = Schema.Struct({
  id: DesktopSnapShotId,
  name: Schema.String,
  mimeType: Schema.Literal("image/png"),
  sizeBytes: Schema.Int,
  source: SnapShotSource,
});
export type DesktopPendingSnapShot = typeof DesktopPendingSnapShot.Type;

export const DesktopSnapShot = Schema.Struct({
  ...DesktopPendingSnapShot.fields,
  dataUrl: Schema.String,
});
export type DesktopSnapShot = typeof DesktopSnapShot.Type;

export const DesktopSnapShotAnimationDestination = Schema.Struct({
  id: DesktopSnapShotId,
  /** The thread pop-out window `viewportFrame` is in; absent for the main window. */
  popoutName: Schema.optional(Schema.String),
  viewportFrame: Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
  }),
  backgroundColor: Schema.String,
  borderColor: Schema.String,
  borderWidth: Schema.Number,
  cornerRadius: Schema.Number,
  details: Schema.optional(
    Schema.Struct({
      appName: SnapShotSource.fields.appName,
      windowTitle: SnapShotSource.fields.windowTitle,
      appIconDataUrl: SnapShotSource.fields.appIconDataUrl,
    }),
  ),
});
export type DesktopSnapShotAnimationDestination = typeof DesktopSnapShotAnimationDestination.Type;

export interface DesktopRuntimeInfo {
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
}

export interface DesktopUpdateState {
  /** In-app installation is enabled. Only status "disabled" rules out release checks too. */
  enabled: boolean;
  status: DesktopUpdateStatus;
  channel: DesktopUpdateChannel;
  currentVersion: string;
  hostArch: DesktopRuntimeArch;
  appArch: DesktopRuntimeArch;
  runningUnderArm64Translation: boolean;
  availableVersion: string | null;
  downloadedVersion: string | null;
  releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote>;
  omittedReleaseCount: number;
  downloadPercent: number | null;
  checkedAt: string | null;
  message: string | null;
  errorContext: "check" | "download" | "install" | null;
  canRetry: boolean;
  notAppliedVersion?: string;
  /** Off only because a managed policy rules out this channel; switching channels turns it on. */
  channelBlockedByPolicy?: true;
  /** The check failed only because this build's track differs from the saved `channel`. */
  trackMismatch?: { readonly buildChannel: DesktopUpdateChannel };
}

export interface DesktopUpdateReleaseNote {
  version: string;
  items: ReadonlyArray<string>;
  totalItems: number;
  /** ISO time from the update feed for the offered version, else `YYYY-MM-DD` from a prerelease version. */
  releasedAt?: string;
  /** Paragraph-style summaries from older releases keep their fixes in `items`. */
  intro?: string;
  /** Generated summaries only, for example "275 changes from 22 contributors". */
  stats?: string;
  footer?: string;
}

export const DesktopUpdateReleaseNoteSchema = Schema.Struct({
  version: Schema.String,
  items: Schema.Array(Schema.String),
  totalItems: Schema.Number,
  releasedAt: Schema.optionalKey(Schema.String),
  intro: Schema.optionalKey(Schema.String),
  stats: Schema.optionalKey(Schema.String),
  footer: Schema.optionalKey(Schema.String),
});

export const DesktopUpdateStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  status: DesktopUpdateStatusSchema,
  channel: DesktopUpdateChannelSchema,
  currentVersion: Schema.String,
  hostArch: DesktopRuntimeArchSchema,
  appArch: DesktopRuntimeArchSchema,
  runningUnderArm64Translation: Schema.Boolean,
  availableVersion: Schema.NullOr(Schema.String),
  downloadedVersion: Schema.NullOr(Schema.String),
  releaseNotes: Schema.Array(DesktopUpdateReleaseNoteSchema),
  omittedReleaseCount: Schema.Number,
  downloadPercent: Schema.NullOr(Schema.Number),
  checkedAt: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
  errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
  canRetry: Schema.Boolean,
  notAppliedVersion: Schema.optionalKey(Schema.String),
  channelBlockedByPolicy: Schema.optionalKey(Schema.Literal(true)),
  trackMismatch: Schema.optionalKey(Schema.Struct({ buildChannel: DesktopUpdateChannelSchema })),
});

export const DesktopCliCommandStateSchema = Schema.Struct({
  supported: Schema.Boolean,
  installedPath: Schema.NullOr(Schema.String),
  onPath: Schema.Boolean,
  shadowedBy: Schema.optionalKey(Schema.String),
  /** For an installed `t3` that is off PATH: the shell startup file that adds it, and whether it has. */
  pathSetup: Schema.optionalKey(Schema.Struct({ file: Schema.String, added: Schema.Boolean })),
  /** The app's bundled `t3` launcher, which runs without Node or a PATH entry. */
  launcherPath: Schema.NullOr(Schema.String),
  /** In WSL-only mode the command is installed in this distro, where the app's server runs. */
  wslDistro: Schema.optionalKey(Schema.String),
});
export type DesktopCliCommandState = typeof DesktopCliCommandStateSchema.Type;

export interface DesktopUpdateActionResult {
  accepted: boolean;
  completed: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateActionResultSchema = Schema.Struct({
  accepted: Schema.Boolean,
  completed: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export interface DesktopUpdateCheckResult {
  checked: boolean;
  state: DesktopUpdateState;
}

export const DesktopUpdateCheckResultSchema = Schema.Struct({
  checked: Schema.Boolean,
  state: DesktopUpdateStateSchema,
});

export const PRIMARY_LOCAL_ENVIRONMENT_ID = "primary";

export interface DesktopEnvironmentBootstrap {
  // Stable backend identity used to reopen routed projects.
  id: string;
  label: string;
  // Actual distro for this run; id stays wsl:default when tracking the default.
  runningDistro?: string | null;
  httpBaseUrl: string | null;
  wsBaseUrl: string | null;
  bootstrapToken?: string;
}

export const DesktopEnvironmentBootstrapSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  runningDistro: Schema.optionalKey(Schema.NullOr(Schema.String)),
  httpBaseUrl: Schema.NullOr(Schema.String),
  wsBaseUrl: Schema.NullOr(Schema.String),
  bootstrapToken: Schema.optionalKey(Schema.String),
});

export const DesktopSshEnvironmentTargetSchema = Schema.Struct({
  alias: Schema.String,
  hostname: Schema.String,
  username: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
});
export type DesktopSshEnvironmentTarget = typeof DesktopSshEnvironmentTargetSchema.Type;

export const DesktopTailscalePeers = Schema.Struct({
  status: Schema.Literals(["running", "off", "unknown"]),
  hosts: Schema.Array(Schema.String),
});
export type DesktopTailscalePeers = typeof DesktopTailscalePeers.Type;

export const TailscalePairingTarget = Schema.Struct({
  host: Schema.String.check(
    Schema.isMaxLength(253),
    Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net$/u),
  ),
  sshUser: Schema.String.check(Schema.isPattern(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/u)),
});
export const TailscalePairingRepair = Schema.Struct({
  ...TailscalePairingTarget.fields,
  expectedEnvironmentId: EnvironmentId.check(
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u),
  ),
  openPairing: Schema.Boolean,
});
export const TailscalePairingReport = Schema.Struct({
  status: Schema.Literals([
    "verified",
    "https-missing",
    "unreachable",
    "other-environment",
    "port-in-use",
    "policy-blocked",
    "server-not-running",
    "https-disabled",
    "tailscale-off",
    "peer-unavailable",
    "ssh-failed",
    "update-required",
    "operator-required",
    "loopback-required",
    "pairing-active",
    "repair-failed",
  ]),
  environmentId: Schema.optionalKey(EnvironmentId),
  remaining: Schema.optionalKey(Schema.Int),
});

export type DesktopSshHostSource = "ssh-config" | "known-hosts";
export const DesktopSshHostSourceSchema = Schema.Literals(["ssh-config", "known-hosts"]);

export interface DesktopDiscoveredSshHost extends DesktopSshEnvironmentTarget {
  // The port the user's SSH config sets for this alias. Absent means unknown, not 22: the
  // system-wide config may set it.
  // For comparison only: OpenSSH still picks the port when connecting.
  readonly configuredPort?: number;
  source: DesktopSshHostSource;
}

export const DesktopDiscoveredSshHostSchema = Schema.Struct({
  alias: Schema.String,
  hostname: Schema.String,
  username: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  configuredPort: Schema.optionalKey(Schema.Number),
  source: DesktopSshHostSourceSchema,
});

export interface DesktopSshEnvironmentBootstrap {
  target: DesktopSshEnvironmentTarget;
  httpBaseUrl: string;
  wsBaseUrl: string;
  pairingToken: string | null;
  /** Opaque claim on this exact live forward, returned only when requested. */
  tunnelClaim?: string;
  remotePort?: number;
  remoteServerKind?: "external" | "managed";
}

export const DesktopSshEnvironmentBootstrapSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  pairingToken: Schema.NullOr(Schema.String),
  tunnelClaim: Schema.optionalKey(Schema.String),
  remotePort: Schema.optionalKey(Schema.Number),
  remoteServerKind: Schema.optionalKey(Schema.Literals(["external", "managed"])),
});

export interface DesktopSshPasswordPromptRequest {
  requestId: string;
  destination: string;
  username: string | null;
  prompt: string;
  expiresAt: string;
}

export const DesktopSshPasswordPromptCancelledType = "ssh-password-prompt-cancelled" as const;

export const DesktopSshPasswordPromptCancelledResultSchema = Schema.Struct({
  type: Schema.Literal(DesktopSshPasswordPromptCancelledType),
  message: Schema.String,
});

export const DesktopSshEnvironmentEnsureOptionsSchema = Schema.Struct({
  issuePairingToken: Schema.optionalKey(Schema.Boolean),
  claimTunnel: Schema.optionalKey(Schema.Boolean),
});

export type DesktopSshEnvironmentEnsureOptions =
  typeof DesktopSshEnvironmentEnsureOptionsSchema.Type;

export const DesktopSshEnvironmentEnsureInputSchema = Schema.Struct({
  target: DesktopSshEnvironmentTargetSchema,
  options: Schema.optionalKey(DesktopSshEnvironmentEnsureOptionsSchema),
});

export const DesktopSshEnvironmentEnsureResultSchema = Schema.Union([
  DesktopSshEnvironmentBootstrapSchema,
  DesktopSshPasswordPromptCancelledResultSchema,
]);

export const DesktopSshHttpBaseUrlInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
});

export const DesktopSshBearerRequestInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  bearerToken: Schema.String,
});

export const DesktopSshBearerBootstrapInputSchema = Schema.Struct({
  httpBaseUrl: Schema.String,
  credential: Schema.String,
});

export const DesktopSshPasswordPromptResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  password: Schema.NullOr(Schema.String),
});

export const PersistedSavedEnvironmentRecordSchema = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  wsBaseUrl: Schema.String,
  httpBaseUrl: Schema.String,
  createdAt: Schema.String,
  lastConnectedAt: Schema.NullOr(Schema.String),
  desktopSsh: Schema.optionalKey(DesktopSshEnvironmentTargetSchema),
  relayManaged: Schema.optionalKey(
    Schema.Struct({
      relayUrl: Schema.String,
    }),
  ),
});
export type PersistedSavedEnvironmentRecord = typeof PersistedSavedEnvironmentRecordSchema.Type;

export type DesktopServerExposureMode = "local-only" | "network-accessible";

export const DesktopServerExposureModeSchema = Schema.Literals([
  "local-only",
  "network-accessible",
]);

const DesktopTailscaleStatus = Schema.Literals([
  "off",
  "unknown",
  "missing-dns",
  "https-disabled",
  "running",
]);

export interface DesktopServerExposureState {
  mode: DesktopServerExposureMode;
  endpointUrl: string | null;
  advertisedHost: string | null;
  tailscaleServeEnabled: boolean;
  tailscaleServePort: number;
  /** Omitted while the desktop deliberately skips Tailscale detection. */
  tailscaleStatus?: typeof DesktopTailscaleStatus.Type;
}

export const DesktopServerExposureStateSchema = Schema.Struct({
  mode: DesktopServerExposureModeSchema,
  endpointUrl: Schema.NullOr(Schema.String),
  advertisedHost: Schema.NullOr(Schema.String),
  tailscaleServeEnabled: Schema.Boolean,
  tailscaleServePort: Schema.Number,
  tailscaleStatus: Schema.optionalKey(DesktopTailscaleStatus),
});

export interface PickFolderOptions {
  initialPath?: string | null;
  targetEnvironmentId?: string;
}

export const PickFolderOptionsSchema = Schema.Struct({
  initialPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  targetEnvironmentId: Schema.optionalKey(Schema.String),
});

/** Oversized files have empty text so the main process never loads their contents. */
export interface PickedThemeFile {
  name: string;
  size: number;
  text: string;
}

export const PickedThemeFileSchema = Schema.Struct({
  name: Schema.String,
  size: Schema.Number,
  text: Schema.String,
});

export interface DesktopWslDistro {
  name: string;
  isDefault: boolean;
  version: 1 | 2;
}

export const DesktopWslDistroSchema = Schema.Struct({
  name: Schema.String,
  isDefault: Schema.Boolean,
  version: Schema.Literals([1, 2]),
});

export interface DesktopWslState {
  enabled: boolean;
  // null means "track the current WSL default distro".
  distro: string | null;
  available: boolean;
  wslOnly: boolean;
  distros: readonly DesktopWslDistro[];
  // Always null in wsl-only mode, which falls back to Windows with a dialog.
  preflightError: string | null;
}

export const DesktopWslStateSchema = Schema.Struct({
  enabled: Schema.Boolean,
  distro: Schema.NullOr(Schema.String),
  available: Schema.Boolean,
  wslOnly: Schema.Boolean,
  distros: Schema.Array(DesktopWslDistroSchema),
  preflightError: Schema.NullOr(Schema.String),
});

export type DesktopPreviewNavStatus =
  | { kind: "Idle" }
  | { kind: "Loading"; url: string; title: string }
  | { kind: "Success"; url: string; title: string }
  | {
      kind: "LoadFailed";
      url: string;
      title: string;
      code: number;
      description: string;
    };

export type DesktopPreviewColorScheme = "system" | "light" | "dark";

export const DesktopPreviewColorSchemeSchema: Schema.Codec<DesktopPreviewColorScheme> =
  Schema.Literals(["system", "light", "dark"]);

export const FAVICON_DATA_URL_MAX_LENGTH = 8192;
export const FAVICON_CAPTURED_AT_MAX = 8_640_000_000_000_000;

export interface DesktopPreviewFavicon {
  dataUrl: string;
  pageUrl: string;
  capturedAt: number;
}

export interface DesktopPreviewTabState {
  tabId: string;
  webContentsId: number | null;
  navStatus: DesktopPreviewNavStatus;
  canGoBack: boolean;
  canGoForward: boolean;
  zoomFactor: number;
  pictureInPicture: boolean;
  colorScheme: DesktopPreviewColorScheme;
  audioMuted: boolean;
  /** Chromium reports playback even when audioMuted is true. */
  audible: boolean;
  controller: "human" | "agent" | "none";
  /** A screenshot or stream of the guest is pending, so the client keeps it painting while hidden. */
  capturing: boolean;
  /** A streamed viewer's panel size, which a fill tab takes while no desktop window shows it. */
  viewerSize: { readonly width: number; readonly height: number } | null;
  favicon?: DesktopPreviewFavicon;
  updatedAt: string;
}

export const DesktopPreviewTabIdSchema = Schema.String.check(Schema.isTrimmed()).check(
  Schema.isNonEmpty(),
);

export interface DesktopPreviewPointerEvent {
  tabId: string;
  phase: "move" | "click";
  x: number;
  y: number;
  sequence: number;
  createdAt: string;
}

export interface DesktopPreviewOpenLinkEvent {
  tabId: string;
  url: string;
  background: boolean;
}

export interface DesktopPreviewFindResultEvent {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
}

export const DesktopPreviewRecordingInputSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pointer"),
    phase: Schema.Literals(["move", "down", "up", "click"]),
    x: Schema.Finite,
    y: Schema.Finite,
    width: Schema.Finite.check(Schema.isGreaterThan(0)),
    height: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    type: Schema.Literal("key"),
    label: Schema.NullOr(Schema.String.check(Schema.isMaxLength(100))),
    held: Schema.Boolean,
    width: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({ type: Schema.Literal("clear") }),
]);
export type DesktopPreviewRecordingInput = typeof DesktopPreviewRecordingInputSchema.Type;
export interface DesktopPreviewRecordingInputEvent {
  readonly tabId: string;
  readonly input: DesktopPreviewRecordingInput;
}

export interface DesktopPreviewWebviewConfig {
  partition: string;
  /** Sandboxed and context-isolated; the picker preload reaches React through a function it runs in the page. */
  webPreferences: string;
  /** Absolute file:// preload URL; null requires disabling element picking. */
  preloadUrl: string | null;
}

export const DesktopPreviewWebviewConfigSchema: Schema.Codec<DesktopPreviewWebviewConfig> =
  Schema.Struct({
    partition: Schema.String,
    webPreferences: Schema.String,
    preloadUrl: Schema.NullOr(Schema.String),
  });

export interface DesktopPreviewAnnotationTheme {
  colorScheme: "light" | "dark";
  radius: string;
  background: string;
  foreground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  border: string;
  input: string;
  ring: string;
  fontSans: string;
  fontMono: string;
}

export const DesktopPreviewAnnotationThemeSchema: Schema.Codec<DesktopPreviewAnnotationTheme> =
  Schema.Struct({
    colorScheme: Schema.Literals(["light", "dark"]),
    radius: Schema.String,
    background: Schema.String,
    foreground: Schema.String,
    popover: Schema.String,
    popoverForeground: Schema.String,
    primary: Schema.String,
    primaryForeground: Schema.String,
    muted: Schema.String,
    mutedForeground: Schema.String,
    accent: Schema.String,
    accentForeground: Schema.String,
    border: Schema.String,
    input: Schema.String,
    ring: Schema.String,
    fontSans: Schema.String,
    fontMono: Schema.String,
  });

export interface DesktopPreviewRecordingFrame {
  tabId: string;
  data: string;
  width: number;
  height: number;
  receivedAt: string;
}

export interface DesktopPreviewRecordingArtifact {
  id: string;
  tabId: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}

export const DesktopPreviewRecordingArtifactSchema: Schema.Codec<DesktopPreviewRecordingArtifact> =
  Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.String,
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

export interface DesktopPreviewScreenshotArtifact {
  id: string;
  tabId: string;
  path: string;
  mimeType: "image/png";
  sizeBytes: number;
  createdAt: string;
}

export const DesktopPreviewScreenshotArtifactSchema: Schema.Codec<DesktopPreviewScreenshotArtifact> =
  Schema.Struct({
    id: Schema.String,
    tabId: DesktopPreviewTabIdSchema,
    path: Schema.String,
    mimeType: Schema.Literal("image/png"),
    sizeBytes: Schema.Int,
    createdAt: Schema.String,
  });

export interface PickedElementStackFrame {
  functionName: string | null;
  fileName: string | null;
  lineNumber: number | null;
  columnNumber: number | null;
}

export const PickedElementStackFrameSchema: Schema.Codec<PickedElementStackFrame> = Schema.Struct({
  functionName: Schema.NullOr(Schema.String),
  fileName: Schema.NullOr(Schema.String),
  lineNumber: Schema.NullOr(Schema.Number),
  columnNumber: Schema.NullOr(Schema.Number),
});

export interface PickedElementPayload {
  pageUrl: string;
  pageTitle: string | null;
  tagName: string;
  selector: string | null;
  htmlPreview: string;
  componentName: string | null;
  source: PickedElementStackFrame | null;
  stack: ReadonlyArray<PickedElementStackFrame>;
  styles: string;
  pickedAt: string;
}

export const PickedElementPayloadSchema: Schema.Codec<PickedElementPayload> = Schema.Struct({
  pageUrl: Schema.String,
  pageTitle: Schema.NullOr(Schema.String),
  tagName: Schema.String,
  selector: Schema.NullOr(Schema.String),
  htmlPreview: Schema.String,
  componentName: Schema.NullOr(Schema.String),
  source: Schema.NullOr(PickedElementStackFrameSchema),
  stack: Schema.Array(PickedElementStackFrameSchema),
  styles: Schema.String,
  pickedAt: Schema.String,
});

export interface PreviewAnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const PreviewAnnotationRectSchema: Schema.Codec<PreviewAnnotationRect> = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

export interface PreviewAnnotationPoint {
  x: number;
  y: number;
}

export const PreviewAnnotationPointSchema: Schema.Codec<PreviewAnnotationPoint> = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

export interface PreviewAnnotationElementTarget {
  id: string;
  element: PickedElementPayload;
  rect: PreviewAnnotationRect;
}

export const PreviewAnnotationElementTargetSchema: Schema.Codec<PreviewAnnotationElementTarget> =
  Schema.Struct({
    id: Schema.String,
    element: PickedElementPayloadSchema,
    rect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationRegionTarget {
  id: string;
  rect: PreviewAnnotationRect;
}

export const PreviewAnnotationRegionTargetSchema: Schema.Codec<PreviewAnnotationRegionTarget> =
  Schema.Struct({
    id: Schema.String,
    rect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationStrokeTarget {
  id: string;
  color: string;
  width: number;
  points: ReadonlyArray<PreviewAnnotationPoint>;
  bounds: PreviewAnnotationRect;
}

export const PreviewAnnotationStrokeTargetSchema: Schema.Codec<PreviewAnnotationStrokeTarget> =
  Schema.Struct({
    id: Schema.String,
    color: Schema.String,
    width: Schema.Number,
    points: Schema.Array(PreviewAnnotationPointSchema),
    bounds: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationStyleChange {
  targetId: string;
  selector: string | null;
  property: string;
  previousValue: string;
  value: string;
}

export const PreviewAnnotationStyleChangeSchema: Schema.Codec<PreviewAnnotationStyleChange> =
  Schema.Struct({
    targetId: Schema.String,
    selector: Schema.NullOr(Schema.String),
    property: Schema.String,
    previousValue: Schema.String,
    value: Schema.String,
  });

export interface PreviewAnnotationScreenshot {
  dataUrl: string;
  width: number;
  height: number;
  cropRect: PreviewAnnotationRect;
}

export const PreviewAnnotationScreenshotSchema: Schema.Codec<PreviewAnnotationScreenshot> =
  Schema.Struct({
    dataUrl: Schema.String,
    width: Schema.Number,
    height: Schema.Number,
    cropRect: PreviewAnnotationRectSchema,
  });

export interface PreviewAnnotationPayload {
  id: string;
  pageUrl: string;
  pageTitle: string | null;
  comment: string;
  elements: ReadonlyArray<PreviewAnnotationElementTarget>;
  regions: ReadonlyArray<PreviewAnnotationRegionTarget>;
  strokes: ReadonlyArray<PreviewAnnotationStrokeTarget>;
  styleChanges: ReadonlyArray<PreviewAnnotationStyleChange>;
  screenshot: PreviewAnnotationScreenshot | null;
  createdAt: string;
}

export const PreviewAnnotationPayloadSchema: Schema.Codec<PreviewAnnotationPayload> = Schema.Struct(
  {
    id: Schema.String,
    pageUrl: Schema.String,
    pageTitle: Schema.NullOr(Schema.String),
    comment: Schema.String,
    elements: Schema.Array(PreviewAnnotationElementTargetSchema),
    regions: Schema.Array(PreviewAnnotationRegionTargetSchema),
    strokes: Schema.Array(PreviewAnnotationStrokeTargetSchema),
    styleChanges: Schema.Array(PreviewAnnotationStyleChangeSchema),
    screenshot: Schema.NullOr(PreviewAnnotationScreenshotSchema),
    createdAt: Schema.String,
  },
);

export type PreviewAnnotationSubmission = "attach" | "send";
export const PreviewAnnotationSubmissionSchema: Schema.Codec<PreviewAnnotationSubmission> =
  Schema.Literals(["attach", "send"]);

export interface PreviewAnnotationSubmissionResult {
  annotation: PreviewAnnotationPayload;
  submission: PreviewAnnotationSubmission;
  screenshotFailed?: boolean;
}
export const PreviewAnnotationSubmissionResultSchema: Schema.Codec<PreviewAnnotationSubmissionResult> =
  Schema.Struct({
    annotation: PreviewAnnotationPayloadSchema,
    submission: PreviewAnnotationSubmissionSchema,
    screenshotFailed: Schema.optionalKey(Schema.Boolean),
  });

export const DesktopPreviewTabInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
});

/** Apply zoom and color scheme at creation to avoid flashing browser defaults. */
export const DesktopPreviewCreateTabInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  zoomFactor: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
  colorScheme: Schema.optional(DesktopPreviewColorSchemeSchema),
  serverTab: Schema.optional(
    Schema.Struct({ threadId: TrimmedNonEmptyString, tabId: TrimmedNonEmptyString }),
  ),
});

export interface DesktopPreviewTabDefaults {
  readonly zoomFactor?: number | undefined;
  readonly colorScheme?: DesktopPreviewColorScheme | undefined;
  readonly serverTab?: { readonly threadId: string; readonly tabId: string } | undefined;
}

export const DesktopPreviewRegisterWebviewInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  webContentsId: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const DesktopPreviewNavigateInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  url: Schema.String,
});

export const DesktopHostServicePairing = Schema.Struct({
  environmentId: EnvironmentId,
  host: Schema.String,
  pairingCode: TrimmedNonEmptyString,
});
export type DesktopHostServicePairing = typeof DesktopHostServicePairing.Type;

export const DesktopPreviewConfigInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  /** Main must derive the partition to ensure its session has UA rewrites and permission handlers. */
  profileId: Schema.optional(BrowserProfileId),
  /** Carry the partition's loopback traffic to the environment instead of this machine. */
  tunnelLoopback: Schema.optional(Schema.Boolean),
});

export interface DesktopPreviewTunnelAccessRequest {
  readonly requestId: string;
  readonly environmentId: EnvironmentId;
}

export const DesktopPreviewTunnelAccessResolutionInputSchema = Schema.Struct({
  requestId: Schema.String,
  /** The environment's tunnel WebSocket URL with its ticket, or null when it cannot be reached. */
  url: Schema.NullOr(Schema.String),
});

/** A loopback port of another environment, reachable on this machine's 127.0.0.1. */
export const DesktopPortForwardSchema = Schema.Struct({
  environmentId: EnvironmentId,
  remotePort: PortSchema,
  /** The same as `remotePort` unless that port was taken here. */
  localPort: PortSchema,
});
export type DesktopPortForward = typeof DesktopPortForwardSchema.Type;

export const DesktopSharesLoopbackInputSchema = Schema.Struct({ environmentId: EnvironmentId });

export const DesktopPortForwardInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  remotePort: PortSchema,
});

export const DesktopPreviewClearDataInputSchema = Schema.Struct({
  environmentId: EnvironmentId,
  /** Omit to clear every profile; otherwise only this profile's partition. */
  profileId: Schema.optional(BrowserProfileId),
});

export const DesktopPreviewSetColorSchemeInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  colorScheme: DesktopPreviewColorSchemeSchema,
});

export const DesktopPreviewSetZoomFactorInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  zoomFactor: Schema.Number.check(Schema.isGreaterThan(0)),
});

export const DesktopPreviewFindInPageInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  text: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
  forward: Schema.Boolean,
  newSession: Schema.Boolean,
});

export const DesktopPreviewSetAudioMutedInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  audioMuted: Schema.Boolean,
});

export const DesktopPreviewSetShownInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  shown: Schema.Boolean,
});

export const DesktopPreviewSetCaptureDrawnInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  drawn: Schema.Boolean,
});

export const DesktopPreviewAnnotationThemeInputSchema = Schema.Struct({
  theme: DesktopPreviewAnnotationThemeSchema,
});

export const DesktopPreviewAnnotationSendEnabledInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  enabled: Schema.Boolean,
});

export const DesktopPreviewArtifactInputSchema = Schema.Struct({
  path: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
});

export const DesktopPreviewReadArtifactInputSchema = Schema.Struct({
  artifactId: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const DesktopPreviewRecordingSaveInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  mimeType: Schema.String.check(Schema.isTrimmed()).check(Schema.isNonEmpty()),
  data: Schema.Uint8Array,
});

export const DesktopMediaReadSchema = Schema.Struct({
  status: Schema.Number,
  mimeType: Schema.String,
  data: Schema.Uint8Array,
});
export type DesktopMediaRead = typeof DesktopMediaReadSchema.Type;

export const DesktopCopyFileInputSchema = Schema.Struct({
  /** Where `path` is; both are null for media that is not a file of an environment. */
  environmentId: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  /** Serves the same file, for one that is not on this computer. */
  url: Schema.String,
  name: Schema.String,
});
export type DesktopCopyFileInput = typeof DesktopCopyFileInputSchema.Type;

/** `superseded`: a newer copy took over the clipboard before this one finished. */
export const DesktopCopyFileResultSchema = Schema.Literals([
  "copied",
  "superseded",
  "fetch-failed",
  "web-page",
  "write-failed",
  "clipboard-failed",
]);
export type DesktopCopyFileResult = typeof DesktopCopyFileResultSchema.Type;

/** `value` is the resolved locale from `prepare` and the transcript from `transcribe`. */
export const DesktopAppleSpeechResultSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.String }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.Literals(["unavailable", "unsupported-locale", "failed"]),
  }),
]);
export type DesktopAppleSpeechResult = typeof DesktopAppleSpeechResultSchema.Type;

export const DesktopAppleSpeechTranscribeInputSchema = Schema.Struct({
  locale: Schema.String.check(Schema.isMaxLength(64)),
  // 16 kHz mono Float32 PCM.
  pcm: Schema.Uint8Array,
});

export const SystemSettingsPaneSchema = Schema.Literals(["full-disk-access"]);
export type SystemSettingsPane = typeof SystemSettingsPaneSchema.Type;

// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
export const DesktopNotchIslandState = Schema.Struct({
  supported: Schema.Boolean,
  enabled: Schema.Boolean,
});
export const DesktopQuickChatState = Schema.Struct({
  shortcut: Schema.NullOr(Schema.String),
  registered: Schema.Boolean,
});
const NotchRowState = Schema.Literals([
  "approval",
  "input",
  "plan",
  "working",
  "done",
  "failed",
  "idle",
]);
const notchRowFields = {
  threadId: Schema.NonEmptyString,
  attentionId: Schema.optionalKey(Schema.NonEmptyString),
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  state: NotchRowState,
};
export const DesktopNotchIslandRow = Schema.Struct({
  ...notchRowFields,
  subagentState: Schema.optionalKey(NotchRowState),
  hasMoreSubagents: Schema.optionalKey(Schema.Boolean),
  subagents: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...notchRowFields, depth: Schema.Int })).check(
      Schema.isMaxLength(24),
    ),
  ),
});
export type DesktopNotchIslandRow = typeof DesktopNotchIslandRow.Type;
export const DesktopNotchIslandSnapshot = Schema.Struct({
  lead: Schema.Literals(["needs-you", "working", "failed", "finished", "idle"]),
  count: Schema.Int,
  needsYou: Schema.Int,
  working: Schema.Int,
  done: Schema.Int,
  failed: Schema.Int,
  rows: Schema.Array(DesktopNotchIslandRow).check(Schema.isMaxLength(4)),
  mediaControls: Schema.optionalKey(Schema.Boolean),
  sony: Schema.optionalKey(
    Schema.Struct({
      environmentId: EnvironmentId,
      expectedAddress: Schema.NullOr(SonySpeakerAddress),
      pinned: Schema.Boolean,
      setup: Schema.NullOr(
        Schema.Struct({
          find: Schema.String,
          devices: SonyDevices,
          empty: Schema.NullOr(Schema.String),
          field: Schema.String,
          hint: Schema.String,
          invalid: Schema.String,
          enable: Schema.String,
          disable: Schema.String,
        }),
      ),
      playback: Schema.Array(
        Schema.Struct({ action: SonyPlaybackAction, label: Schema.String }),
      ).check(Schema.isMaxLength(4)),
      title: Schema.String,
      refresh: Schema.String,
      busy: Schema.Boolean,
      status: Schema.NullOr(Schema.String),
      error: Schema.NullOr(Schema.String),
      mute: Schema.NullOr(
        Schema.Struct({ action: Schema.Literals(["mute", "unmute"]), label: Schema.String }),
      ),
      levels: Schema.Array(
        Schema.Struct({
          channel: Schema.Literals(["subwoofer", "rear", "volume"]),
          value: Schema.Int,
          down: Schema.NullOr(SonyAction),
          up: Schema.NullOr(SonyAction),
          decrease: Schema.String,
          increase: Schema.String,
          label: Schema.String,
        }),
      ).check(Schema.isMaxLength(3)),
    }),
  ),
});
export type DesktopNotchIslandSnapshot = typeof DesktopNotchIslandSnapshot.Type;
const NotchChatReceipt = Schema.NullOr(
  Schema.Struct({ requestId: Schema.NonEmptyString, accepted: Schema.Boolean }),
);
export const DesktopNotchIslandSelections = Schema.Array(
  Schema.Struct({
    questionId: Schema.NonEmptyString,
    values: Schema.Array(Schema.String).check(Schema.isMaxLength(32)),
  }),
).check(Schema.isMinLength(1), Schema.isMaxLength(8));
export const DesktopNotchIslandChat = Schema.Struct({
  threadId: Schema.NonEmptyString,
  title: Schema.String,
  working: Schema.Boolean,
  canOperate: Schema.Boolean,
  steerRunId: Schema.NullOr(Schema.NonEmptyString),
  sendResult: NotchChatReceipt,
  answerResult: NotchChatReceipt,
  userInput: Schema.NullOr(
    Schema.Struct({
      requestId: Schema.NonEmptyString,
      questions: Schema.Array(
        Schema.Struct({
          id: Schema.NonEmptyString,
          question: Schema.NonEmptyString,
          multiSelect: Schema.Boolean,
          allowsEmpty: Schema.Boolean,
          minSelections: Schema.Int,
          options: Schema.Array(
            Schema.Struct({
              label: Schema.NonEmptyString,
              description: Schema.String,
              value: Schema.String,
            }),
          ).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
        }),
      ).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
    }),
  ),
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(["user", "assistant", "note", "tool", "detail"]),
      text: Schema.String,
      icon: Schema.optionalKey(Schema.String),
      shimmer: Schema.optionalKey(Schema.Boolean),
      open: Schema.optionalKey(Schema.Boolean),
    }),
  ).check(Schema.isMaxLength(40)),
  approval: Schema.NullOr(
    Schema.Struct({
      requestId: Schema.NonEmptyString,
      summary: Schema.String,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});
export type DesktopNotchIslandChat = typeof DesktopNotchIslandChat.Type;
const sonyIslandTarget = {
  type: Schema.Literal("sony"),
  environmentId: EnvironmentId,
  expectedAddress: Schema.NullOr(SonySpeakerAddress),
};
export const DesktopNotchIslandChatCommand = Schema.Union([
  Schema.Struct({
    ...sonyIslandTarget,
    action: Schema.Literals(["select", "manual"]),
    address: SonySpeakerAddress,
  }),
  Schema.Struct({
    ...sonyIslandTarget,
    action: Schema.Union([SonyAction, Schema.Literals(["discover", "disable", "mac", "activate"])]),
    address: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({ type: Schema.Literal("close") }),
  Schema.Struct({
    type: Schema.Literals(["open", "popout", "navigate", "stop"]),
    threadId: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("send"),
    threadId: Schema.NonEmptyString,
    requestId: Schema.NonEmptyString,
    dispatchMode: Schema.Literals(["start", "queue", "steer"]),
    steerRunId: Schema.optionalKey(Schema.NonEmptyString),
    text: Schema.NonEmptyString.check(Schema.isMaxLength(20000)),
  }),
  Schema.Struct({
    type: Schema.Literal("toggle"),
    threadId: Schema.NonEmptyString,
    itemId: Schema.String,
    open: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("answer"),
    threadId: Schema.NonEmptyString,
    requestId: Schema.NonEmptyString,
    attemptId: Schema.NonEmptyString,
    selections: DesktopNotchIslandSelections,
  }),
  Schema.Struct({
    type: Schema.Literal("approval"),
    threadId: Schema.NonEmptyString,
    requestId: Schema.NonEmptyString,
    decision: Schema.Literals(["accept", "decline"]),
  }),
]);
export type DesktopNotchIslandChatCommand = typeof DesktopNotchIslandChatCommand.Type;

export function acceptsSonyIslandCommand(
  sony: DesktopNotchIslandSnapshot["sony"],
  command: Extract<DesktopNotchIslandChatCommand, { type: "sony" }>,
) {
  if (
    !sony ||
    command.environmentId !== sony.environmentId ||
    command.expectedAddress !== sony.expectedAddress
  )
    return false;
  const { action } = command;
  if (action === "mac") return true;
  if (sony.busy) return false;
  if (action === "discover" || action === "manual") return sony.setup !== null;
  if (action === "select")
    return sony.setup?.devices.some(({ address }) => address === command.address) ?? false;
  if (!sony.expectedAddress) return false;
  if (action === "disable") return sony.setup !== null;
  return (
    action === "activate" ||
    action === "refresh" ||
    action === sony.mute?.action ||
    sony.playback.some((control) => action === control.action) ||
    sony.levels.some((level) => action === level.down || action === level.up)
  );
}

export const DesktopThreadNotificationTarget = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)),
  environmentId: EnvironmentId.check(Schema.isMaxLength(512)),
  threadId: ThreadId.check(Schema.isMaxLength(512)),
  sideChatParentId: Schema.NullOr(ThreadId.check(Schema.isMaxLength(512))),
});
export type DesktopThreadNotificationTarget = typeof DesktopThreadNotificationTarget.Type;

export const DesktopThreadNotification = Schema.Struct({
  ...DesktopThreadNotificationTarget.fields,
  visitedAtMs: Schema.NullOr(Schema.Finite),
  completion: Schema.Boolean,
  tag: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  title: Schema.String.check(Schema.isMaxLength(128)),
  body: Schema.String.check(Schema.isMaxLength(1024)),
});
export type DesktopThreadNotification = typeof DesktopThreadNotification.Type;

export type DesktopThreadNotificationEvent =
  | { type: "activated"; target: DesktopThreadNotificationTarget }
  | { type: "failed"; notification: DesktopThreadNotification }
  | {
      type: "restore";
      notifications: ReadonlyArray<
        Pick<DesktopThreadNotification, "id" | "tag" | "environmentId" | "threadId" | "visitedAtMs">
      >;
    };

export interface DesktopBridge {
  notchIsland?: {
    getState: () => Promise<typeof DesktopNotchIslandState.Type>;
    setEnabled: (enabled: boolean) => Promise<typeof DesktopNotchIslandState.Type>;
    publishSnapshot: (snapshot: DesktopNotchIslandSnapshot | null) => Promise<void>;
    publishChat: (chat: DesktopNotchIslandChat | null) => Promise<void>;
    onChatCommand: (listener: (command: DesktopNotchIslandChatCommand) => void) => () => void;
  };
  quickChat?: {
    getState: () => Promise<typeof DesktopQuickChatState.Type>;
    setShortcut: (shortcut: string | null) => Promise<typeof DesktopQuickChatState.Type>;
    onToggle: (listener: () => void) => () => void;
    expand: (name: string) => Promise<void>;
  };
  keepAwake?: {
    getEnabled: () => Promise<boolean>;
    setEnabled: (enabled: boolean) => Promise<boolean>;
    setActivity: (active: boolean) => Promise<void>;
  };
  isCustomFrontend?: () => boolean;
  restoreBundledFrontend?: () => Promise<void>;
  chooseCustomFrontend?: () => Promise<void>;
  readonly connectConfig?: {
    readonly clerkPublishableKey: string;
    readonly clerkJwtTemplate: string;
    readonly relayUrl: string;
  } | null;
  getAppBranding: () => DesktopAppBranding | null;
  getDatabaseMigrationProgress?: () => Promise<DatabaseMigrationProgress | null>;
  /** `null` until the desktop host has read the login shell's environment; ask again later. */
  getRelayTelemetryEnabled: () => boolean | null;
  getPathForFile: (file: File) => string;
  getClientPlatform: () => string;
  restartAudioService?: () => Promise<boolean>;
  setNotificationBadge: (badge: { count: number; image: string | null }) => Promise<void>;
  onNotificationBadgeClear: (listener: () => void) => () => void;
  /** Used only on Windows, where Electron drops clicks on a web notification that timed out. */
  threadNotifications?: {
    /** Returns whether native delivery started. Windows can report a failure later. */
    show: (notification: DesktopThreadNotification) => Promise<boolean>;
    close: (id: string) => Promise<void>;
    setReady: (ready: boolean) => Promise<void>;
    onEvent: (listener: (event: DesktopThreadNotificationEvent) => void) => () => void;
  };
  onSystemResume: (listener: () => void) => () => void;
  onTrackpadScrollBegin: (listener: () => void) => () => void;
  onTrackpadScrollEnd: (listener: () => void) => () => void;
  /** Chromium can hold a `localStorage` write in memory for up to a minute; this commits it to disk. */
  flushLocalStorage?: () => Promise<void>;
  /**
   * Renderer `window.focus()` cannot raise an Electron window, and on Wayland
   * only the main process can spend a notification click's activation token.
   */
  revealWindow: () => Promise<void>;
  /**
   * A thread pop-out is an empty window this page draws into. The main process refuses
   * `window.open`, so this lets the next `window.open("about:blank", name)` through.
   */
  allowThreadPopout: (name: string) => Promise<void>;
  revealThreadPopout: (name: string) => Promise<void>;
  /**
   * The OS locale as a BCP-47 tag, which the renderer cannot read for itself:
   * the packaged app ships only the `en-US` Chromium locale pak, so
   * `navigator.language` and the default `Intl` locale are pinned to `en-US`
   * regardless of OS settings.
   */
  getSystemLocale: () => string | null;
  /** The OS's preferred languages, most preferred first; `navigator.languages` is pinned like the locale. */
  getPreferredSystemLanguages: () => readonly string[];
  /** False when the OS turned off middle-click PRIMARY paste (`gtk-enable-primary-paste`). */
  getPrimaryPasteEnabled?: () => boolean;
  getLocalEnvironmentBootstraps: () => readonly DesktopEnvironmentBootstrap[];
  getLocalEnvironmentEnabled: () => boolean;
  setLocalEnvironmentEnabled: (enabled: boolean) => Promise<void>;
  /** The environment ID recorded in this app's T3 home, such as its own machine's background service. */
  getHostEnvironmentId?: () => Promise<string | null>;
  /** Single-use pairing prepared at startup for the service holding this app's home. */
  takeHostServicePairing?: () => Promise<DesktopHostServicePairing | null>;
  /** `rejectedToken` is one the local server refused: it is replaced, never returned again. */
  getLocalEnvironmentBearerToken: (rejectedToken?: string) => Promise<string>;
  getClientSettings: () => Promise<ClientSettings | null>;
  setClientSettings: (settings: ClientSettings) => Promise<void>;
  getConnectionCatalog: () => Promise<string | null>;
  setConnectionCatalog: (catalog: string, sshTunnelClaim?: string) => Promise<boolean>;
  discoverTailscalePeers?: () => Promise<DesktopTailscalePeers>;
  repairTailscalePairing?: (
    input: typeof TailscalePairingRepair.Type,
  ) => Promise<typeof TailscalePairingReport.Type>;
  discoverSshHosts: () => Promise<readonly DesktopDiscoveredSshHost[]>;
  resolveSshHost: (alias: string) => Promise<DesktopSshEnvironmentTarget>;
  requestSnapShotPermissions: (includeAccessibility: boolean) => Promise<void>;
  getSnapShotState: () => Promise<DesktopSnapShotState>;
  setupSnapShot: (action: DesktopSnapShotSetupAction) => Promise<void>;
  previewSnapShotConfig: (
    request: DesktopCaptureConfigRequest,
  ) => Promise<DesktopCaptureConfigPreview | null>;
  applySnapShotConfig: (previewId: string) => Promise<DesktopCaptureConfigApplied>;
  checkSnapShotShortcut: (
    shortcut: SnapShotShortcut,
  ) => Promise<DesktopSnapShotShortcutAvailability>;
  setSnapShotShortcutSuppressed: (suppressed: boolean) => Promise<void>;
  listPendingSnapShots: () => Promise<readonly DesktopPendingSnapShot[]>;
  readSnapShot: (id: string) => Promise<DesktopSnapShot>;
  setSnapShotAnimationDestination: (
    destination: DesktopSnapShotAnimationDestination,
  ) => Promise<void>;
  dismissSnapShotAnimation: (id: DesktopSnapShotId) => Promise<void>;
  acknowledgeSnapShot: (id: string) => Promise<void>;
  ensureSshEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: DesktopSshEnvironmentEnsureOptions,
  ) => Promise<DesktopSshEnvironmentBootstrap>;
  releaseSshTunnelClaim: (claim: string) => Promise<void>;
  disconnectSshEnvironment: (target: DesktopSshEnvironmentTarget) => Promise<void>;
  fetchSshEnvironmentDescriptor: (httpBaseUrl: string) => Promise<ExecutionEnvironmentDescriptor>;
  bootstrapSshBearerSession: (
    httpBaseUrl: string,
    credential: string,
  ) => Promise<AuthAccessTokenResult>;
  fetchSshSessionState: (httpBaseUrl: string, bearerToken: string) => Promise<AuthSessionState>;
  onSshPasswordPrompt: (listener: (request: DesktopSshPasswordPromptRequest) => void) => () => void;
  /** Fires with a prompt's request id once it is answered, cancelled, expired or abandoned. */
  onSshPasswordPromptSettled: (listener: (requestId: string) => void) => () => void;
  resolveSshPasswordPrompt: (requestId: string, password: string | null) => Promise<void>;
  getServerExposureState: () => Promise<DesktopServerExposureState>;
  setServerExposureMode: (mode: DesktopServerExposureMode) => Promise<DesktopServerExposureState>;
  setTailscaleServeEnabled: (input: {
    readonly enabled: boolean;
    readonly port?: number;
  }) => Promise<DesktopServerExposureState>;
  getAdvertisedEndpoints: () => Promise<readonly AdvertisedEndpoint[]>;
  getWslState: () => Promise<DesktopWslState>;
  setWslBackendEnabled: (enabled: boolean) => Promise<DesktopWslState>;
  setWslDistro: (distro: string | null) => Promise<DesktopWslState>;
  setWslOnly: (enabled: boolean) => Promise<DesktopWslState>;
  pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
  /** Maps a Windows path to the one a local backend (`primary` or `wsl:…`) sees; null when it cannot. */
  toLocalBackendPath: (backendId: string, windowsPath: string) => Promise<string | null>;
  pickProjectFavicon: (initialPath?: string) => Promise<string | null>;
  pickThemeFiles: () => Promise<readonly PickedThemeFile[] | null>;
  setTheme: (theme: DesktopTheme) => Promise<void>;
  receiveProviderAuthCallback: (authorizationUrl: string) => Promise<string>;
  cancelProviderAuthCallback: (authorizationUrl: string) => Promise<void>;
  startFileDrag: (input: { environmentId: EnvironmentId; path: string }) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  /** Reads http(s) media in the main process, outside renderer CORS and CSP; null on network failure. */
  readMedia: (url: string) => Promise<DesktopMediaRead | null>;
  /** Writes a PNG from the main process; the renderer's clipboard rejects writes while the window is unfocused. */
  writeClipboardPng: (png: Uint8Array) => Promise<void>;
  /** Puts a file itself on the OS clipboard; absent in desktop versions without it. */
  copyFile?: (input: DesktopCopyFileInput) => Promise<DesktopCopyFileResult>;
  /** Consumes a native Ctrl+V in a WSL desktop window when Chromium supplied no paste data. */
  takeWslImagePaste?: () => Promise<Uint8Array | null>;
  openSystemSettings: (pane: SystemSettingsPane) => Promise<boolean>;
  checkSystemPermission: (pane: SystemSettingsPane) => Promise<boolean>;
  probeRemoteEditors: () => Promise<readonly EditorId[]>;
  /**
   * Pastes the clipboard in the focused page of the main window, or of the thread pop-out
   * `threadPopoutName`. Does nothing when another window has the keyboard by then.
   */
  pasteAsText: (threadPopoutName?: string) => Promise<void>;
  onMenuAction: (listener: (action: string) => void) => () => void;
  onSnapShotEvent: (listener: (event: DesktopSnapShotEvent) => void) => () => void;
  onQuitShortcut: (listener: (event: QuitShortcutHintEvent) => void) => () => void;
  getWindowChrome?: () => DesktopWindowChrome;
  setWindowTranslucency?: (enabled: boolean) => Promise<boolean>;
  runWindowControl?: (
    action: DesktopWindowControl,
    threadPopoutName?: string,
  ) => Promise<boolean | null>;
  getWindowFullscreenState: () => boolean;
  /** Hears the main window, or only the thread pop-out `threadPopoutName`. */
  onWindowFullscreenStateChange: (
    listener: (fullscreen: boolean) => void,
    threadPopoutName?: string,
  ) => () => void;
  getWindowZoomFactor: () => number;
  /**
   * Whether the main window is out of view, which its page cannot see while a pop-out is open or
   * an agent captures a browser tab.
   */
  onWindowHiddenStateChange: (listener: (hidden: boolean) => void) => () => void;
  getUpdateState: () => Promise<DesktopUpdateState>;
  /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
  setUpdateChannel: (
    channel: DesktopUpdateChannel,
    minimumVersion?: string,
  ) => Promise<DesktopUpdateState>;
  checkForUpdate: () => Promise<DesktopUpdateCheckResult>;
  downloadUpdate: () => Promise<DesktopUpdateActionResult>;
  /** With a version, installs only that downloaded build. */
  installUpdate: (expectedVersion?: string) => Promise<DesktopUpdateActionResult>;
  onUpdateState: (listener: (state: DesktopUpdateState) => void) => () => void;
  cliCommand: {
    getState: () => Promise<DesktopCliCommandState>;
    install: () => Promise<DesktopCliCommandState>;
    uninstall: () => Promise<DesktopCliCommandState>;
    addToPath: () => Promise<DesktopCliCommandState>;
  };
  webLinks: {
    setReady: (ready: boolean) => Promise<void>;
    onOpen: (listener: (url: string) => void) => () => void;
  };
  appActivation: {
    setReady: (ready: boolean) => Promise<void>;
    complete: (response: DesktopAppActivationResponse) => Promise<void>;
    onRequest: (listener: (request: DesktopAppActivationRequest) => void) => () => void;
  };
  preview: DesktopPreviewBridge;
  /** On-device dictation through macOS 26 SpeechAnalyzer; absent in older desktop builds. */
  appleSpeech?: {
    supportedLocales: () => Promise<readonly string[]>;
    prepare: (locale: string) => Promise<DesktopAppleSpeechResult>;
    transcribe: (input: { locale: string; pcm: Uint8Array }) => Promise<DesktopAppleSpeechResult>;
  };
}

/** Renderer callback invoked by Electron with a fresh user gesture before display-media capture. */
export const DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER = "__t3DesktopPreviewRecordingCapture";

/**
 * Dictation for the annotation editor drawn inside a preview guest. The guest only shows
 * controls and forwards trusted user gestures; the renderer records, with its consent
 * checks, and publishes state back. `shortcuts` are the dictation chords in effect.
 */
export const DesktopPreviewAnnotationVoiceConfigSchema = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(64)),
  shortcuts: Schema.Array(KeybindingShortcut).check(Schema.isMaxLength(16)),
});
export type DesktopPreviewAnnotationVoiceConfig =
  typeof DesktopPreviewAnnotationVoiceConfigSchema.Type;

export const DesktopPreviewAnnotationVoiceEventSchema = Schema.Struct({
  sessionId: Schema.String.check(Schema.isMaxLength(64)),
  text: Schema.String.check(Schema.isMaxLength(100_000)),
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  selectionEnd: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  action: Schema.Literals([
    "sync",
    "start",
    "stop",
    "cancel",
    "skip",
    "settings",
    "key",
    "focus",
    "blur",
  ]),
  keyboard: Schema.optional(
    Schema.Struct({
      type: Schema.Literals(["keydown", "keyup"]),
      key: Schema.String.check(Schema.isMaxLength(32)),
      code: Schema.String.check(Schema.isMaxLength(64)),
      metaKey: Schema.Boolean,
      ctrlKey: Schema.Boolean,
      shiftKey: Schema.Boolean,
      altKey: Schema.Boolean,
      repeat: Schema.Boolean,
    }),
  ),
});
export type DesktopPreviewAnnotationVoiceEvent =
  typeof DesktopPreviewAnnotationVoiceEventSchema.Type;

export const DesktopPreviewAnnotationVoiceStateSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  sessionId: Schema.String.check(Schema.isMaxLength(64)),
  available: Schema.Boolean,
  phase: Schema.Literals([
    "idle",
    "preparing",
    "recording",
    "transcribing",
    "post-processing",
    "error",
  ]),
  status: Schema.NullOr(Schema.String),
  errorAction: Schema.NullOr(Schema.Literals(["retry", "settings"])),
  preview: Schema.NullOr(Schema.String),
  level: Schema.Number,
  shortcutLabel: Schema.NullOr(Schema.String),
  freezesEditor: Schema.Boolean,
  blocksSubmission: Schema.Boolean,
  draft: Schema.NullOr(Schema.Struct({ text: Schema.String, cursor: Schema.Int })),
});
export type DesktopPreviewAnnotationVoiceState =
  typeof DesktopPreviewAnnotationVoiceStateSchema.Type;

export const DesktopPreviewPickElementInputSchema = Schema.Struct({
  tabId: DesktopPreviewTabIdSchema,
  voice: Schema.optional(DesktopPreviewAnnotationVoiceConfigSchema),
});

export interface DesktopPreviewBridge {
  setForwardedShortcuts: (shortcuts: ReadonlyArray<PreviewForwardedShortcut>) => Promise<void>;
  createTab: (tabId: string, defaults?: DesktopPreviewTabDefaults) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  registerWebview: (tabId: string, webContentsId: number) => Promise<void>;
  navigate: (tabId: string, url: string) => Promise<void>;
  goBack: (tabId: string) => Promise<void>;
  goForward: (tabId: string) => Promise<void>;
  refresh: (tabId: string) => Promise<void>;
  stopLoading: (tabId: string) => Promise<void>;
  zoomIn: (tabId: string) => Promise<void>;
  zoomOut: (tabId: string) => Promise<void>;
  resetZoom: (tabId: string) => Promise<void>;
  setZoomFactor: (tabId: string, zoomFactor: number) => Promise<void>;
  hardReload: (tabId: string) => Promise<void>;
  setColorScheme: (tabId: string, colorScheme: DesktopPreviewColorScheme) => Promise<void>;
  setAudioMuted: (tabId: string, audioMuted: boolean) => Promise<void>;
  findInPage: (
    tabId: string,
    text: string,
    options: { forward: boolean; newSession: boolean },
  ) => Promise<void>;
  stopFindInPage: (tabId: string) => Promise<void>;
  /** Tells the tab's server whether its webview is on screen. */
  setShown: (tabId: string, shown: boolean) => Promise<void>;
  /** Tells the tab's server whether its webview is drawn at full detail for a capture. */
  setCaptureDrawn: (tabId: string, drawn: boolean) => Promise<void>;
  /** Closes DevTools when they are already open. */
  openDevTools: (tabId: string) => Promise<void>;
  closeDevTools: (tabId: string) => Promise<void>;
  clearCookies: (environmentId: EnvironmentId, profileId?: string) => Promise<void>;
  clearCache: (environmentId: EnvironmentId, profileId?: string) => Promise<void>;
  getPreviewConfig: (
    environmentId: EnvironmentId,
    profileId?: string,
    tunnelLoopback?: boolean,
  ) => Promise<DesktopPreviewWebviewConfig>;
  /** Main asks for an environment's tunnel URL once per connection a tunnelled page opens. */
  onTunnelAccessRequest: (
    listener: (request: DesktopPreviewTunnelAccessRequest) => void,
  ) => () => void;
  resolveTunnelAccess: (requestId: string, url: string | null) => Promise<void>;
  /** Forwards an environment's loopback port to this machine until stopped or the app quits. */
  forwardPort: (environmentId: EnvironmentId, remotePort: number) => Promise<DesktopPortForward>;
  stopPortForward: (environmentId: EnvironmentId, remotePort: number) => Promise<void>;
  listPortForwards: () => Promise<ReadonlyArray<DesktopPortForward>>;
  /** Whether the environment runs on this machine, where its ports need no forward. */
  sharesLoopback: (environmentId: EnvironmentId) => Promise<boolean>;
  onPortForwards: (listener: (forwards: ReadonlyArray<DesktopPortForward>) => void) => () => void;
  listBrowserImportSources: () => Promise<ReadonlyArray<BrowserImportSource>>;
  importBrowserCookies: (input: {
    readonly environmentId: EnvironmentId;
    readonly sourceId: BrowserImportSourceId;
    readonly sourceProfileDirectory: string;
    readonly targetProfileId: string;
  }) => Promise<BrowserImportResult>;
  setAnnotationTheme: (theme: DesktopPreviewAnnotationTheme) => Promise<void>;
  setAnnotationSendEnabled: (tabId: string, enabled: boolean) => Promise<void>;
  annotationVoice: {
    onEvent: (
      listener: (tabId: string, event: DesktopPreviewAnnotationVoiceEvent) => void,
    ) => () => void;
    update: (state: DesktopPreviewAnnotationVoiceState) => Promise<void>;
  };
  /** Resolves with the annotation and attach/send intent, or null on cancellation. Rejects if activation fails. */
  pickElement: (
    tabId: string,
    voice?: DesktopPreviewAnnotationVoiceConfig,
  ) => Promise<PreviewAnnotationSubmissionResult | null>;
  cancelPickElement: (tabId: string) => Promise<void>;
  captureScreenshot: (
    tabId: string,
  ) => Promise<DesktopPreviewScreenshotArtifact | PreviewCaptureFailureEncoded>;
  revealArtifact: (path: string) => Promise<void>;
  copyArtifactToClipboard: (path: string) => Promise<void>;
  /** Reads a capture this app saved, by its artifact id; rejects files over `maxBytes`. */
  readArtifact: (artifactId: string, maxBytes: number) => Promise<Uint8Array>;
  pictureInPicture: {
    open: (tabId: string) => Promise<void>;
    close: (tabId: string) => Promise<void>;
  };
  recording: {
    onInput: (listener: (event: DesktopPreviewRecordingInputEvent) => void) => () => void;
    startScreencast: (tabId: string) => Promise<void | PreviewCaptureFailureEncoded>;
    stopScreencast: (tabId: string) => Promise<void>;
    save: (
      tabId: string,
      mimeType: string,
      data: Uint8Array,
    ) => Promise<DesktopPreviewRecordingArtifact>;
  };
  onStateChange: (listener: (tabId: string, state: DesktopPreviewTabState) => void) => () => void;
  onPointerEvent: (listener: (event: DesktopPreviewPointerEvent) => void) => () => void;
  onOpenLink: (listener: (event: DesktopPreviewOpenLinkEvent) => void) => () => void;
  onFindResult: (listener: (event: DesktopPreviewFindResultEvent) => void) => () => void;
}

export type ConfirmDialogVariant = "default" | "destructive";

export interface ConfirmDialogOptions {
  readonly variant?: ConfirmDialogVariant;
  /** Which button takes focus on open. Defaults to Cancel; destructive confirms always keep Cancel. */
  readonly initialFocus?: "confirm" | "cancel";
}

export interface LocalApi {
  dialogs: {
    pickFolder: (options?: PickFolderOptions) => Promise<string | null>;
    confirm: (message: string, options?: ConfirmDialogOptions) => Promise<boolean>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
    openSystemSettings: (pane: SystemSettingsPane) => Promise<void>;
  };
  contextMenu: {
    show: <T extends string>(
      items: readonly ContextMenuItem<T>[],
      position?: { x: number; y: number },
      source?: ContextMenuSource,
      options?: { minWidth: number },
    ) => Promise<T | null>;
    close: () => Promise<void>;
  };
  persistence: {
    getClientSettings: () => Promise<ClientSettings | null>;
    setClientSettings: (settings: ClientSettings) => Promise<void>;
  };
}
