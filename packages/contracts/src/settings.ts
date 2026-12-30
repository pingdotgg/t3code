import { ReadAloudPreference } from "./readAloud.ts";
import {
  TANDEM_CURSOR_DEFAULT_COLOR,
  TANDEM_MEMORY_DEFAULT,
  TandemCursorColor,
  TandemCursorStyle,
} from "./desktopControl.ts";
import {
  TANDEM_KOKORO_DEFAULT_VOICE,
  TANDEM_VOICE_SPEED_MAX,
  TANDEM_VOICE_SPEED_MIN,
  TandemReplyEngine,
  TandemVoiceProvider,
} from "./tandemVoice.ts";
import { WorkspaceProfile } from "./workspaceProfile.ts";
import { EasDeviceHostConfigs, SimlockDeviceHostConfigs, SshDeviceHostConfigs } from "./device.ts";
import {
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
  AuthSettingsWriteScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
} from "./auth.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Struct from "effect/Struct";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  EnvironmentId,
  ForwardCompatibleNullable,
  CliArgsString,
  ForwardCompatibleOptional,
  IsoDateTime,
  OmittedWhenNull,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { UsageModelFilter } from "./usage.ts";
import { SecretProviderId, SecretProviderSlug } from "./secretReference.ts";
import { containsSecretReference, SettingsSecretValue } from "./settingsSecretValue.ts";
import {
  EnvironmentMachineKind,
  EnvironmentName,
  ThreadEnvMode,
  WorktreeSubmodules,
} from "./environment.ts";
import { KeybindingShortcut } from "./keybindings.ts";
import { CustomModelSetting, ProviderOptionSelections } from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import { PingFeatures, PingFeaturesPatch } from "./pingFeatures.ts";
import { ProjectScript, type ProjectMutation } from "./project.ts";
import { DEFAULT_RUNTIME_MODE, RuntimeMode } from "./providerPolicy.ts";
import { BotsProactiveGate, KevEngageThreshold } from "./kev.ts";
import { BrowserProfile, BrowserProfileId, DEFAULT_BROWSER_PROFILE_ID } from "./browserProfile.ts";
import {
  BrowserRecordingFrameRate,
  DEFAULT_BROWSER_RECORDING_FRAME_RATE,
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
  PreviewAppearancePreference,
  PreviewViewportSetting,
  PreviewZoomFactor,
} from "./preview.ts";
import {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderDriverKind,
} from "./providerInstance.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";
import {
  CloudSpeechModelId,
  SpeechAcceleration,
  SpeechCorrectionCue,
  SpeechCustomWords,
  SpeechLanguage,
  SpeechModelUnloadTimeout,
  SpeechPostProcessingPromptSettings,
} from "./speech.ts";
import {
  DisabledSkills,
  DisabledSkillsProjectOverride,
  McpServerConfig,
  McpServerName,
  McpServerProjectOverride,
  McpServerProjectOverrides,
  McpServers,
} from "./agentTools.ts";

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const DiffLayout = Schema.Literals(["stacked", "split"]);
export type DiffLayout = typeof DiffLayout.Type;
const DEFAULT_DIFF_LAYOUT: DiffLayout = "stacked";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 1;
export const MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 90;
export const SidebarAutoSettleAfterDays = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    maximum: MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  }),
);
export type SidebarAutoSettleAfterDays = typeof SidebarAutoSettleAfterDays.Type;
const DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS: SidebarAutoSettleAfterDays = 7;

export const MAX_SNOOZE_PRESET_MINUTES = 30 * 24 * 60;
export const MAX_SNOOZE_PRESETS = 8;
export const SnoozePresetDay = Schema.Literals([
  "today",
  "tomorrow",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);
export type SnoozePresetDay = typeof SnoozePresetDay.Type;
/** `after` wakes a fixed time from now. `at` wakes at a local time; a weekday is its next occurrence after today. */
export const SnoozePresetSetting = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("after"),
    minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SNOOZE_PRESET_MINUTES })),
  }),
  Schema.Struct({
    kind: Schema.Literal("at"),
    day: SnoozePresetDay,
    time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  }),
]);
export type SnoozePresetSetting = typeof SnoozePresetSetting.Type;
export const SnoozePresetSettings = Schema.Array(SnoozePresetSetting).check(
  Schema.isMaxLength(MAX_SNOOZE_PRESETS),
);
export const DEFAULT_SNOOZE_PRESETS: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "after", minutes: 60 },
  { kind: "after", minutes: 180 },
  { kind: "at", day: "today", time: "18:00" },
  { kind: "at", day: "tomorrow", time: "09:00" },
  { kind: "at", day: "monday", time: "09:00" },
];
/** A wake so far out it never comes; the thread stays snoozed until woken by hand. */
export const INDEFINITE_SNOOZE_UNTIL = "9999-12-31T23:59:59.000Z";

export const MIN_GLASS_OPACITY = 40;
export const MAX_GLASS_OPACITY = 100;
export const GlassOpacity = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_GLASS_OPACITY,
    maximum: MAX_GLASS_OPACITY,
  }),
);
export type GlassOpacity = typeof GlassOpacity.Type;
const DEFAULT_GLASS_OPACITY: GlassOpacity = 80;

export const MIN_APPEARANCE_CONTRAST = 50;
export const MAX_APPEARANCE_CONTRAST = 200;
export const AppearanceContrast = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_APPEARANCE_CONTRAST, maximum: MAX_APPEARANCE_CONTRAST }),
);
export type AppearanceContrast = typeof AppearanceContrast.Type;
const DEFAULT_APPEARANCE_CONTRAST: AppearanceContrast = 100;
export const MIN_PANEL_ANIMATION_DURATION_MS = 0;
export const MAX_PANEL_ANIMATION_DURATION_MS = 400;
export const PanelAnimationDurationMs = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_PANEL_ANIMATION_DURATION_MS,
    maximum: MAX_PANEL_ANIMATION_DURATION_MS,
  }),
);
export type PanelAnimationDurationMs = typeof PanelAnimationDurationMs.Type;
const DEFAULT_PANEL_ANIMATION_DURATION_MS: PanelAnimationDurationMs = 0;

export const MIN_INTERFACE_FONT_SIZE = 12;
export const MAX_INTERFACE_FONT_SIZE = 20;
export const InterfaceFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_INTERFACE_FONT_SIZE, maximum: MAX_INTERFACE_FONT_SIZE }),
);
export type InterfaceFontSize = typeof InterfaceFontSize.Type;
export const DEFAULT_INTERFACE_FONT_SIZE: InterfaceFontSize = 16;

export const MIN_PROMPT_FONT_SIZE = 12;
export const MAX_PROMPT_FONT_SIZE = 20;
export const PromptFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_PROMPT_FONT_SIZE, maximum: MAX_PROMPT_FONT_SIZE }),
);
export type PromptFontSize = typeof PromptFontSize.Type;
export const DEFAULT_PROMPT_FONT_SIZE: PromptFontSize = 14;

export const MIN_CODE_FONT_SIZE = 10;
export const MAX_CODE_FONT_SIZE = 18;
export const CodeFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_CODE_FONT_SIZE, maximum: MAX_CODE_FONT_SIZE }),
);
export type CodeFontSize = typeof CodeFontSize.Type;
export const DEFAULT_CODE_FONT_SIZE: CodeFontSize = 13;

export const MIN_TERMINAL_FONT_SIZE = 8;
export const MAX_TERMINAL_FONT_SIZE = 20;
export const TerminalFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_TERMINAL_FONT_SIZE, maximum: MAX_TERMINAL_FONT_SIZE }),
);
export type TerminalFontSize = typeof TerminalFontSize.Type;
const DEFAULT_TERMINAL_FONT_SIZE: TerminalFontSize = 12;

// "artwork" follows the running channel and shows nothing on Latest. The fixed artwork
// modes let any channel opt into a specific channel's art.
export const EnvironmentIdentificationMode = Schema.Literals([
  "artwork",
  "nightly-artwork",
  "dev-artwork",
  "pill",
  "none",
]);
export type EnvironmentIdentificationMode = typeof EnvironmentIdentificationMode.Type;
export const DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE: EnvironmentIdentificationMode = "artwork";

export const SnapShotKeyChord = KeybindingShortcut.check(
  Schema.makeFilter(
    (shortcut) =>
      shortcut.metaKey ||
      shortcut.ctrlKey ||
      shortcut.shiftKey ||
      shortcut.altKey ||
      shortcut.modKey ||
      "Snapshot shortcut requires a modifier.",
  ),
);
export type SnapShotKeyChord = typeof SnapShotKeyChord.Type;
export const SNAP_SHOT_MODIFIERS = ["shift", "meta", "control", "alt"] as const;
export const SnapShotModifier = Schema.Literals(SNAP_SHOT_MODIFIERS);
export type SnapShotModifier = typeof SnapShotModifier.Type;
export const SnapShotShortcut = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("both-shift-keys") }),
  Schema.Struct({ kind: Schema.Literal("modifier-pair"), modifier: SnapShotModifier }),
  SnapShotKeyChord,
]);
export type SnapShotShortcut = typeof SnapShotShortcut.Type;
export const SnapShotSound = Schema.Literals(["soft-pop", "camera-shutter"]);
export type SnapShotSound = typeof SnapShotSound.Type;
const DEFAULT_SNAP_SHOT_SOUND: SnapShotSound = "soft-pop";

export type SnapShotModifierPairShortcut = Extract<SnapShotShortcut, { readonly kind: string }>;

export function isModifierPairShortcut(
  shortcut: SnapShotShortcut,
): shortcut is SnapShotModifierPairShortcut {
  return "kind" in shortcut;
}

export function snapShotShortcutModifierPair(
  shortcut: SnapShotModifierPairShortcut,
): SnapShotModifier {
  return shortcut.kind === "both-shift-keys" ? "shift" : shortcut.modifier;
}

const APPLE_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Command",
  control: "Control",
  alt: "Option",
};
const OTHER_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Super",
  control: "Ctrl",
  alt: "Alt",
};

export function snapShotModifierPairLabel(modifier: SnapShotModifier, apple: boolean): string {
  const label = (apple ? APPLE_MODIFIER_LABELS : OTHER_MODIFIER_LABELS)[modifier];
  return `${label} + ${label}`;
}
const DEFAULT_SNAP_SHOT_SHORTCUT: SnapShotShortcut = {
  kind: "both-shift-keys",
};

/** `warn` messages the agent responsible; `limit` also stops its heaviest run in an emergency. */
export const MemoryMonitorMode = Schema.Literals(["off", "warn", "limit"]);
export type MemoryMonitorMode = typeof MemoryMonitorMode.Type;

export const NotificationMode = Schema.Literals([
  "off",
  "notifications",
  "sound",
  "notifications-and-sound",
]);
export type NotificationMode = typeof NotificationMode.Type;

export const QuitConfirmationMode = Schema.Literals(["direct", "hold", "double-click"]);
export type QuitConfirmationMode = typeof QuitConfirmationMode.Type;
const DEFAULT_QUIT_CONFIRMATION_MODE: QuitConfirmationMode = "hold";

const LegacyConfirmQuit = Schema.Boolean.pipe(
  Schema.decodeTo(
    QuitConfirmationMode,
    SchemaTransformation.transform({
      decode: (confirmQuit): QuitConfirmationMode => (confirmQuit ? "hold" : "direct"),
      encode: (mode) => mode === "hold",
    }),
  ),
);

const QuitConfirmationModeSetting = Schema.Union([QuitConfirmationMode, LegacyConfirmQuit]);

export const FontFamilyPreference = Schema.String.check(Schema.isMaxLength(200));
export type FontFamilyPreference = typeof FontFamilyPreference.Type;

/** Clients apply each environment theme set once; later local choices persist until the next set. Empty clears it. */
export const DefaultThemePreference = Schema.String.check(Schema.isMaxLength(64));
// Excluded from RPC patches so t3 theme set can validate syntax and resolvability.
export type DefaultThemePreference = typeof DefaultThemePreference.Type;

/** A mode clients apply once per set, like the default theme. Empty sets none. */
export const DefaultAppearancePreference = Schema.Literals(["", "light", "dark", "system"]);
export type DefaultAppearancePreference = typeof DefaultAppearancePreference.Type;

export const DEFAULT_BROWSER_VIEWPORT: PreviewViewportSetting = FILL_PREVIEW_VIEWPORT;
export const DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW = true;
export const BrowserLinkTarget = Schema.Literals(["system", "app"]);
export type BrowserLinkTarget = typeof BrowserLinkTarget.Type;
export const DEFAULT_BROWSER_LINK_TARGET: BrowserLinkTarget = "system";
/**
 * Where a plain click opens a subagent, a side chat or a linked environment's thread: beside the
 * thread you are in, or in its place. A modified click opens it in the other one.
 */
export const SideThreadOpenTarget = Schema.Literals(["panel", "main"]);
export type SideThreadOpenTarget = typeof SideThreadOpenTarget.Type;
const DEFAULT_SIDE_THREAD_OPEN_TARGET: SideThreadOpenTarget = "panel";
/** Where a click on a file link in the chat opens the file. */
const FileLinkOpenTarget = Schema.Literals(["dialog", "panel"]);
/**
 * What the address bar searches with when the input is not an address.
 * "custom" uses `browserCustomSearchUrl`, a template with `%s` for the query.
 */
export const BrowserSearchEngine = Schema.Literals([
  "duckduckgo",
  "google",
  "bing",
  "brave",
  "kagi",
  "ecosia",
  "custom",
]);
export type BrowserSearchEngine = typeof BrowserSearchEngine.Type;
export const DEFAULT_BROWSER_SEARCH_ENGINE: BrowserSearchEngine = "duckduckgo";
export const BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH = 2048;
export const BrowserCustomSearchUrl = Schema.String.check(
  Schema.isMaxLength(BROWSER_CUSTOM_SEARCH_URL_MAX_LENGTH),
);

export const LoadBalancingWeights = Schema.Record(
  TrimmedNonEmptyString,
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
);

export const DiffColorScheme = Schema.Literals(["red-green", "blue-orange"]);
export type DiffColorScheme = typeof DiffColorScheme.Type;

export const ChatWidth = Schema.Literals(["comfortable", "wide", "full"]);
export type ChatWidth = typeof ChatWidth.Type;

/** How wide inline HTML previews grow: "chat" keeps them in the chat column. */
export const HtmlPreviewWidth = Schema.Literals(["chat", "wide", "full"]);
export type HtmlPreviewWidth = typeof HtmlPreviewWidth.Type;

/** How the composer shows reasoning effort: the level's name, or rising bars. */
export const EffortDisplay = Schema.Literals(["label", "bars"]);
export type EffortDisplay = typeof EffortDisplay.Type;

export const ToolCallVisibility = Schema.Literals(["showAll", "hideSuccessful", "hideAll", "zen"]);
export type ToolCallVisibility = typeof ToolCallVisibility.Type;

/** What the open thread reads to a screen reader: turn status, the agent's in-between messages too, or every step. */
export const ScreenReaderAnnouncements = Schema.Literals(["status", "messages", "everything"]);
export type ScreenReaderAnnouncements = typeof ScreenReaderAnnouncements.Type;

export const ModelFavorite = Schema.Struct({
  provider: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export const ModelFavorites = Schema.Array(ModelFavorite);
export const ProviderModelPreferences = Schema.Record(
  ProviderInstanceId,
  Schema.Struct({
    hiddenModels: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  }),
);
export type ModelPreferences = {
  readonly favorites: typeof ModelFavorites.Type;
  readonly providerModelPreferences: typeof ProviderModelPreferences.Type;
};

const TandemVoiceSpeed = Schema.Number.check(
  Schema.isBetween({ minimum: TANDEM_VOICE_SPEED_MIN, maximum: TANDEM_VOICE_SPEED_MAX }),
);

export const VoiceShortcutMode = Schema.Literals(["auto", "hold", "toggle"]);
export type VoiceShortcutMode = typeof VoiceShortcutMode.Type;

export const VoiceMicrophoneEntry = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("default") }),
  Schema.Struct({ kind: Schema.Literal("device"), deviceId: Schema.String, label: Schema.String }),
]);
export type VoiceMicrophoneEntry = typeof VoiceMicrophoneEntry.Type;

/**
 * Where this device sends microphone audio. A cloud grant names the forwarding environment and
 * the provider; an OpenRouter grant also names the exact model, since OpenRouter has no default.
 */
export const VoiceTranscriptionDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("environment"), environmentId: EnvironmentId }),
  Schema.Struct({
    kind: Schema.Literal("cloud"),
    environmentId: EnvironmentId,
    provider: Schema.Literals(["openai", "xai", "elevenlabs"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("cloud"),
    environmentId: EnvironmentId,
    provider: Schema.Literal("openrouter"),
    model: CloudSpeechModelId,
  }),
]);
export type VoiceTranscriptionDestination = typeof VoiceTranscriptionDestination.Type;

/** Which Messaging messages notify on this device. Per-conversation choices override it. */
export const MessagingNotifications = Schema.Literals(["off", "dms-and-mentions", "all"]);

/** `until` is the status's `expiresAt`; `null` lasts until the status is cleared. */
export const MessagingDoNotDisturbFromStatus = Schema.Struct({
  until: Schema.NullOr(Schema.String),
  /** Set for a while with `/dnd`, not by a status: only `until` or the person ends it. */
  timed: Schema.optionalKey(Schema.Literal(true)),
});
export type MessagingDoNotDisturbFromStatus = typeof MessagingDoNotDisturbFromStatus.Type;
export type MessagingNotifications = typeof MessagingNotifications.Type;

/** One conversation's notifications: every new message, only mentions and replies, or none. */
export const MessagingConversationNotify = Schema.Literals(["all", "mentions", "nothing"]);
export type MessagingConversationNotify = typeof MessagingConversationNotify.Type;

/**
 * The Hub changes some defaults after people have saved settings. A device saves every client
 * setting, so a changed default would never reach it: each revision lists the old defaults it
 * replaced, and a stored value still equal to one is dropped once so the new default applies.
 */
const REPLACED_CLIENT_DEFAULTS: ReadonlyArray<{
  readonly revision: number;
  readonly replaced: Readonly<Record<string, unknown>>;
}> = [
  {
    // 2026-12-16: Braden's settings became everyone's.
    revision: 1,
    replaced: {
      boringSidebarEnabled: false,
      threadPopoutWindowsEnabled: false,
      toolCallVisibility: "showAll",
      screenReaderAnnouncements: "status",
      screenReaderWindowTitle: false,
      threadDetailsUsageEnabled: false,
    },
  },
];

export const CLIENT_SETTINGS_DEFAULTS_REVISION = Math.max(
  0,
  ...REPLACED_CLIENT_DEFAULTS.map((entry) => entry.revision),
);

/**
 * Upgrades stored client settings, before decoding, to the current defaults: once per revision,
 * a value still equal to the default that revision replaced is dropped. Stored settings with no
 * revision predate them all. Anything else, and every later choice, is kept.
 */
export function migrateClientSettingsDefaults(
  stored: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const from = typeof stored["defaultsRevision"] === "number" ? stored["defaultsRevision"] : 0;
  if (from >= CLIENT_SETTINGS_DEFAULTS_REVISION) return { ...stored };
  const next: Record<string, unknown> = { ...stored };
  for (const { revision, replaced } of REPLACED_CLIENT_DEFAULTS) {
    if (revision <= from) continue;
    for (const [key, old] of Object.entries(replaced)) {
      if (next[key] === old) delete next[key];
    }
  }
  next["defaultsRevision"] = CLIENT_SETTINGS_DEFAULTS_REVISION;
  return next;
}

/**
 * The Hub titles threads and writes commit text with Claude Haiku. Without Claude, the first
 * available text generator is used instead.
 */
export const DEFAULT_TEXT_GENERATION_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
};

export const TelemetryTier = Schema.Literals(["off", "minimal", "full"]);
export type TelemetryTier = typeof TelemetryTier.Type;
export const isTelemetryTier = Schema.is(TelemetryTier);
export const DEFAULT_TELEMETRY_TIER: TelemetryTier = "minimal";

const TELEMETRY_TIER_RANK = { off: 0, minimal: 1, full: 2 } as const satisfies Record<
  TelemetryTier,
  number
>;
/** The tier that collects less. */
export const lowerTelemetryTier = (a: TelemetryTier, b: TelemetryTier): TelemetryTier =>
  TELEMETRY_TIER_RANK[a] <= TELEMETRY_TIER_RANK[b] ? a : b;
export const isTelemetryTierBelow = (a: TelemetryTier, b: TelemetryTier): boolean =>
  TELEMETRY_TIER_RANK[a] < TELEMETRY_TIER_RANK[b];

export const TANDEM_TELEMETRY_SNOOZE_MS = 24 * 60 * 60_000;

/**
 * When the Tandem telemetry snooze ends, or null when none is active. An end further off than a
 * snooze can last is a changed clock or an edited file, and does not count.
 */
export function tandemTelemetrySnoozeEnd(until: string | null, now: number): number | null {
  const end = until === null ? Number.NaN : Date.parse(until);
  return end > now && end - now <= TANDEM_TELEMETRY_SNOOZE_MS ? end : null;
}

/**
 * A saved tier. Only a missing key reads the default. A value this build cannot read may be a
 * newer or hand-edited opt-out, so it decodes as `off`.
 */
const SavedTelemetryTier = Schema.Unknown.pipe(
  Schema.decodeTo(
    TelemetryTier,
    SchemaTransformation.transform({
      decode: (value): TelemetryTier => (isTelemetryTier(value) ? value : "off"),
      encode: (tier) => tier,
    }),
  ),
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_TELEMETRY_TIER)),
);

export const ClientSettingsSchema = Schema.Struct({
  notificationMode: NotificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("off" as const)),
  ),
  hostRequestNotificationsEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  inAppNotificationsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  messagingNotifications: MessagingNotifications.pipe(
    Schema.withDecodingDefault(Effect.succeed("dms-and-mentions" as const)),
  ),
  /** Conversation key (`g:<groupId>` or `c:<pubkey>`) → its notification choice. */
  messagingConversationNotify: Schema.Record(Schema.String, MessagingConversationNotify).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  notificationsOnlyWhenNeeded: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  diffColorScheme: DiffColorScheme.pipe(
    Schema.withDecodingDefault(Effect.succeed("red-green" as const)),
  ),
  chatWidth: ChatWidth.pipe(Schema.withDecodingDefault(Effect.succeed("comfortable" as const))),
  htmlPreviewWidth: HtmlPreviewWidth.pipe(
    Schema.withDecodingDefault(Effect.succeed("chat" as const)),
  ),
  usageLimitsShowUsed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  effortDisplay: EffortDisplay.pipe(Schema.withDecodingDefault(Effect.succeed("label" as const))),
  loadBalancingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  loadBalancingWeights: LoadBalancingWeights.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  appearanceContrast: AppearanceContrast.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_APPEARANCE_CONTRAST)),
  ),
  // Zero avoids per-frame layout work from width/height transitions.
  panelAnimationDurationMs: PanelAnimationDurationMs.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PANEL_ANIMATION_DURATION_MS)),
  ),
  browserDefaultViewport: PreviewViewportSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_VIEWPORT)),
  ),
  browserDefaultZoomFactor: PreviewZoomFactor.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_ZOOM_FACTOR)),
  ),
  browserDefaultAppearance: PreviewAppearancePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_APPEARANCE)),
  ),
  browserRecordingFrameRate: BrowserRecordingFrameRate.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_RECORDING_FRAME_RATE)),
  ),
  browserRecordingShowKeyPresses: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  browserRecordingShowMousePresses: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),

  browserLinkTarget: BrowserLinkTarget.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_LINK_TARGET)),
  ),

  browserSearchEngine: BrowserSearchEngine.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_SEARCH_ENGINE)),
  ),

  // Kept when the engine is switched away from "custom" so switching back restores it.
  browserCustomSearchUrl: BrowserCustomSearchUrl.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),

  browserAutoShowFloatingPreview: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW)),
  ),

  browserProfiles: Schema.Array(BrowserProfile).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),

  browserDefaultProfileId: BrowserProfileId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_PROFILE_ID)),
  ),

  confirmQuit: QuitConfirmationModeSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_QUIT_CONFIRMATION_MODE)),
  ),
  keepRunningInTray: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmTerminalClose: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  confirmThreadUnpin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  diffFilesCollapsed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffLayout: DiffLayout.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_LAYOUT))),
  environmentIdentificationMode: EnvironmentIdentificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE)),
  ),
  glassOpacity: GlassOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GLASS_OPACITY)),
  ),
  fontSizeInterface: InterfaceFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_INTERFACE_FONT_SIZE)),
  ),
  fontSizePrompt: PromptFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROMPT_FONT_SIZE)),
  ),
  fontSizeCode: CodeFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CODE_FONT_SIZE)),
  ),
  fontSizeTerminal: TerminalFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TERMINAL_FONT_SIZE)),
  ),
  fontFamilyCode: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilyComposer: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilySans: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilyTerminal: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),

  fontSmoothing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Older installs also decode to null; onboarding must additionally require an empty workspace.
  onboardingCompletedAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  // Mirrors ServerSettings.githubStarPromptDismissed; synced directly rather than via UnifiedSettings.
  githubStarPromptDismissed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  labsWarningAccepted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Shows the hidden Labs section. Typing its phrase into settings search sets this. */
  hiddenSettingsUnlocked: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  persistComposerContextStrip: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  sharedPanelWidth: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),

  favorites: ModelFavorites.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: ProviderModelPreferences.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  pullRequestMergeMethodOverrides: Schema.Record(
    TrimmedNonEmptyString,
    PullRequestMergeMethod,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),

  pullRequestLinksOpenInApp: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),

  composerRichTextEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sendShortcut: Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("enter")),
  ),
  followUpBehavior: Schema.Literals(["queue", "steer"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("steer")),
  ),
  sideThreadOpenTarget: SideThreadOpenTarget.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDE_THREAD_OPEN_TARGET)),
  ),
  fileLinkOpenTarget: FileLinkOpenTarget.pipe(
    Schema.withDecodingDefault(Effect.succeed("dialog" as const)),
  ),
  proactivePanelsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  showSkillsInSlashMenu: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  boringSidebarEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  boringSidebarMultilineRows: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  threadPopoutWindowsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  toolCallVisibility: ToolCallVisibility.pipe(
    Schema.withDecodingDefault(Effect.succeed("hideSuccessful" as const)),
  ),
  foldBackgroundUpdates: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  openThreadsAtLastUserMessage: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  screenReaderAnnouncements: ScreenReaderAnnouncements.pipe(
    Schema.withDecodingDefault(Effect.succeed("everything" as const)),
  ),
  screenReaderWindowTitle: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Retired Labs toggle. Still read as the default for the Usage item in threadDetailsItems.
  threadDetailsUsageEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Sparse show/hide overrides for thread details card items. Missing ids use the client's
  // default, so new items appear for everyone and unknown ids survive a downgrade.
  threadDetailsItems: Schema.Record(Schema.String, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // Thread details card section ids, top first. Sections missing here take their default place,
  // so new sections appear and unknown ids survive a downgrade. Empty means the default order.
  threadDetailsOrder: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // Sidebar thread row item ids per line ("top", "title", "bottom", "hidden"). Ids missing from
  // every line use the client's default line, so new items appear and unknown ids survive a downgrade.
  sidebarRowLayout: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // When `sidebarRowLayout` last changed here or by an agent; only newer agent sets apply.
  sidebarRowLayoutSetAt: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sidebarWorkingShelfEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  // Superseded by voiceMicrophones; read only to seed an empty order.
  voiceMicrophone: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // Device-local microphone order. Recording uses the first connected entry.
  voiceMicrophones: Schema.Array(VoiceMicrophoneEntry).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  voiceShortcutMode: VoiceShortcutMode.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  readAloud: ReadAloudPreference,
  speechLanguage: SpeechLanguage.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  speechTranslateToEnglish: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  speechCustomWords: SpeechCustomWords.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  speechSilenceFiltering: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  speechStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  speechRemoveFillerWords: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  speechPostProcessingPrompt: SpeechPostProcessingPromptSettings.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({ mode: "default" as const, customInstructions: "" }),
    ),
  ),
  speechCorrectionWord: SpeechCorrectionCue.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // A locale code or "system". Open string so new locales and downgrades need no migration.
  language: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("en"))),
  snapShotEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  snapShotIncludeAccessibility: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  snapShotShortcut: SnapShotShortcut.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SHORTCUT)),
  ),
  snapShotPlaySound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  snapShotSound: SnapShotSound.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SOUND)),
  ),
  snapShotFlash: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  snapShotAnimations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  wordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  broadcastMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Opt-in TeX typesetting in rendered Markdown. Off keeps math parsing and
  // KaTeX out of the render path entirely.
  mathRenderingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  workspaceProfile: Schema.NullOr(WorkspaceProfile).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The Hub defaults these settings were upgraded to; see `migrateClientSettingsDefaults`. */
  defaultsRevision: Schema.Number.pipe(
    Schema.withDecodingDefault(Effect.succeed(CLIENT_SETTINGS_DEFAULTS_REVISION)),
  ),
  /** This device's telemetry choice. Unreadable values decode as `off`, never as the default. */
  telemetryTier: SavedTelemetryTier,
  /** When the user made the choice, so a newer choice on a host is not lowered by an older one. */
  telemetryTierUpdatedAt: Schema.optionalKey(IsoDateTime),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

/** Labs toggles saved on the client. Full telemetry reports the names of those that are on. */
export const CLIENT_LABS_SETTING_KEYS = [
  "threadPopoutWindowsEnabled",
  "keepRunningInTray",
  "foldBackgroundUpdates",
] as const satisfies ReadonlyArray<keyof ClientSettings>;
export type ClientSettingsPatch = Partial<ClientSettings>;

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = Schema.decodeSync(ClientSettingsSchema)({});

const UsageModelTokenPrice = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
);

/** Omitted cache rates use the input rate. */
export const UsageModelPriceOverride = Schema.Struct({
  inputCostPerMillionTokens: UsageModelTokenPrice,
  outputCostPerMillionTokens: UsageModelTokenPrice,
  cacheReadCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
  cacheWriteCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
});
export type UsageModelPriceOverride = typeof UsageModelPriceOverride.Type;

export const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export type ProviderSettingsFormControl = "text" | "password" | "textarea" | "switch" | "select";

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  readonly descriptionLink?: { readonly label: string; readonly href: string } | undefined;
  /** Holds a short value such as a number, so it needs no room for a path or an address. */
  readonly short?: boolean | undefined;
  /** Decides how the provider signs in, so it goes with the account, not with how it starts. */
  readonly signIn?: boolean | undefined;
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  /** Shows the field only while the named select field holds one of these values. */
  readonly visibleWhen?:
    | { readonly field: string; readonly values: ReadonlyArray<string> }
    | undefined;
}

export function secretSettingsFields(schema: {
  readonly fields: Readonly<Record<string, Schema.Top>>;
}): ReadonlyArray<string> {
  return Object.entries(schema.fields).flatMap(([field, fieldSchema]) => {
    return isSecretSetting(fieldSchema) ? [field] : [];
  });
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      /** Store this credential separately and expose only whether it is configured to clients. */
      readonly settingsSecret?: boolean | undefined;
      /** Set by `SettingsSecretValue`: the credential may name a secret provider reference. */
      readonly settingsSecretReference?: boolean | undefined;
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

export function secretSetting<S extends Schema.Top>(schema: S): S["Rebuild"] {
  return schema.annotateKey({ settingsSecret: true });
}

/** A masked form field is a credential too, so none is saved or sent to clients as plain text. */
export function isSecretSetting(schema: Schema.Top): boolean {
  const annotations = Schema.resolveAnnotationsKey(schema) ?? Schema.resolveAnnotations(schema);
  return (
    annotations?.settingsSecret === true ||
    annotations?.providerSettingsForm?.control === "password"
  );
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

export function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

export const CodexSettings = makeProviderSettingsSchema(
  {
    setupMode: Schema.optionalKey(Schema.Literals(["managed", "existing"])).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    /** The user moved it off its ChatGPT connection, so clients offer the way back. */
    switchedFromChatGpt: Schema.optionalKey(Schema.Boolean).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Config folder",
        description: "Where Codex keeps its settings, sign-in and sessions. Sets CODEX_HOME.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Account folder",
        description: "Separate sign-in for a second account.",
        providerSettingsForm: {
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    launchArgs: CliArgsString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Extra arguments for codex app-server.",
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "shadowHomePath", "launchArgs"],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

const CLAUDE_AUTO_COMPACT_WINDOW_PATTERN = /^(?:|[1-9]\d{5}|1000000)$/;

export const IDLE_COMPACTION_MODES = [
  { value: "onReturn", label: "When you return" },
  { value: "beforeCacheExpires", label: "Before the cache expires (beta)" },
  { value: "off", label: "Never" },
] as const;
export const IdleCompactionMode = Schema.Literals(IDLE_COMPACTION_MODES.map((mode) => mode.value));
export type IdleCompactionMode = typeof IdleCompactionMode.Type;

// Shipped clients reject the whole server config unless `compactIdleThreads` is boolean.
// Keep the mode in `idleCompaction`, but accept strings from older servers.
const LegacyCompactIdleThreads = Schema.Union([Schema.Boolean, IdleCompactionMode]);

const INSTANCE_IDLE_COMPACTION_MODES = [
  { value: "default", label: "Use default" },
  ...IDLE_COMPACTION_MODES,
] as const;
const InstanceIdleCompaction = Schema.Literals(
  INSTANCE_IDLE_COMPACTION_MODES.map((mode) => mode.value),
);

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Config folder",
        description:
          "Where Claude keeps its settings, sign-in and sessions. Sets CLAUDE_CONFIG_DIR.",
        providerSettingsForm: { placeholder: "~/.claude", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Extra arguments for claude.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    autoCompactWindow: TrimmedString.check(
      Schema.isPattern(CLAUDE_AUTO_COMPACT_WINDOW_PATTERN),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Auto-compact after",
        description: "From 100,000 to 1,000,000 tokens.",
        providerSettingsForm: {
          placeholder: "e.g. 300000",
          short: true,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    idleCompaction: InstanceIdleCompaction.pipe(
      Schema.withDecodingDefault(Effect.succeed("default" as const)),
      Schema.annotateKey({
        title: "Compact idle threads",
        description: "For idle threads over 200,000 tokens.",
        providerSettingsForm: {
          control: "select",
          options: INSTANCE_IDLE_COMPACTION_MODES,
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "autoCompactWindow", "idleCompaction", "launchArgs"],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

export const ANTIGRAVITY_AUTH_METHODS = [
  { value: "oauth-personal", label: "Google account" },
  // Antigravity 1.5.30 dropped this method; Enterprise accounts sign in with Google instead.
  { value: "oauth-business", label: "Gemini Enterprise (Antigravity 1.5.27 and earlier)" },
  { value: "gemini-api-key", label: "Gemini API key" },
  { value: "agent-platform", label: "Agent Platform (Vertex AI)" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;
export const AntigravityAuthMethod = Schema.Literals(
  ANTIGRAVITY_AUTH_METHODS.map((method) => method.value),
);
export type AntigravityAuthMethod = typeof AntigravityAuthMethod.Type;
const antigravityGcpFieldVisibility = {
  field: "authMethod",
  values: ["oauth-business", "agent-platform"],
} satisfies ProviderSettingsFormAnnotation["visibleWhen"];

export const AntigravitySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethod: AntigravityAuthMethod.pipe(
      Schema.withDecodingDefault(Effect.succeed("oauth-personal" as const)),
      Schema.annotateKey({
        title: "Sign-in method",
        description:
          "Google account uses your existing plan, including Gemini Enterprise: sign in with your Workspace account and choose your Enterprise plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.",
        providerSettingsForm: {
          control: "select",
          signIn: true,
          options: ANTIGRAVITY_AUTH_METHODS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    apiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        description: "Gemini or Vertex AI express key.",
        providerSettingsForm: {
          control: "password",
          signIn: true,
          placeholder: "Optional",
          clearWhenEmpty: "omit",
          visibleWhen: { field: "authMethod", values: ["gemini-api-key", "agent-platform"] },
        },
      }),
    ),
    gcpProject: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Google Cloud project",
        description: "The project's ID, not its name.",
        providerSettingsForm: {
          signIn: true,
          placeholder: "my-project-id",
          clearWhenEmpty: "omit",
          visibleWhen: antigravityGcpFieldVisibility,
        },
      }),
    ),
    gcpLocation: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Google Cloud region",
        description: "Needed together with the project.",
        providerSettingsForm: {
          signIn: true,
          placeholder: "us-central1",
          short: true,
          clearWhenEmpty: "omit",
          visibleWhen: antigravityGcpFieldVisibility,
        },
      }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Command",
        description: "Program to run, as a name or a full path.",
        providerSettingsForm: { placeholder: "Automatic", clearWhenEmpty: "persist" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"] },
);
export type AntigravitySettings = typeof AntigravitySettings.Type;

export const UsageLimitSourceConfig = Schema.Struct({
  kind: Schema.Literals(["cliproxy", "http"]),
  label: Schema.optional(TrimmedNonEmptyString),
  url: TrimmedNonEmptyString,
  managementKey: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    secretSetting,
  ),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type UsageLimitSourceConfig = typeof UsageLimitSourceConfig.Type;

export const TextGeneratorKind = Schema.Literals(["openaiCompatible", "anthropic"]);
export type TextGeneratorKind = typeof TextGeneratorKind.Type;

const TextGeneratorBaseUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash
      );
    } catch {
      return false;
    }
  }),
);

/** A model API that only generates text. Its key shares the id namespace with provider instances. */
export const TextGeneratorConfig = Schema.Struct({
  kind: TextGeneratorKind,
  label: Schema.optional(TrimmedNonEmptyString),
  baseUrl: TextGeneratorBaseUrl,
  apiKey: SettingsSecretValue.pipe(Schema.withDecodingDefault(Effect.succeed("")), secretSetting),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type TextGeneratorConfig = typeof TextGeneratorConfig.Type;

/** Replaces a generator only while it exists, so an edit cannot bring back one removed meanwhile. */
export const TextGeneratorUpdate = Schema.Struct({ update: TextGeneratorConfig });
export type TextGeneratorUpdate = typeof TextGeneratorUpdate.Type;

export const TextGeneratorModel = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type TextGeneratorModel = typeof TextGeneratorModel.Type;

export const ListTextGeneratorModelsInput = Schema.Struct({
  id: ProviderInstanceId,
  /**
   * Unsaved settings to check before saving, such as from the add dialog. A redacted key keeps
   * the one saved under `id`.
   */
  config: Schema.optional(TextGeneratorConfig),
  /** Skip the server's cached list and ask the API again. */
  refresh: Schema.optional(Schema.Boolean),
  /** Also have a model answer a tiny prompt, which proves the key, endpoint, and model. */
  test: Schema.optional(Schema.Boolean),
  /** With `test`, the model to try; a cheap listed one when omitted. */
  model: Schema.optional(TrimmedNonEmptyString),
});
export type ListTextGeneratorModelsInput = typeof ListTextGeneratorModelsInput.Type;

export const ListTextGeneratorModelsResult = Schema.Struct({
  models: Schema.Array(TextGeneratorModel),
  /** The model that answered, when `test` was set. */
  testedModel: Schema.optional(TrimmedNonEmptyString),
});
export type ListTextGeneratorModelsResult = typeof ListTextGeneratorModelsResult.Type;

export class TextGeneratorError extends Schema.TaggedError<TextGeneratorError>()(
  "TextGeneratorError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export const SecretProviderKind = SecretProviderSlug.pipe(Schema.brand("SecretProviderKind"));
export type SecretProviderKind = typeof SecretProviderKind.Type;

export const SecretProviderLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** Kinds decode their own config; unknown-kind envelopes round-trip verbatim across versions. */
export const SecretProviderConfig = Schema.Struct({
  kind: SecretProviderKind,
  label: TrimmedNonEmptyString,
  config: Schema.optionalKey(Schema.Unknown),
});
export type SecretProviderConfig = typeof SecretProviderConfig.Type;

// Limits that may change later are enforced on writes only, never on the stored envelope. The
// server also checks the kind and its config against the secret providers it has loaded.
const SecretProviderConfigWrite = Schema.Struct({
  ...SecretProviderConfig.fields,
  label: SecretProviderLabel,
});

export const SourceControlHostSettings = Schema.Record(Schema.String, Schema.Unknown);
export type SourceControlHostSettings = typeof SourceControlHostSettings.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpLogsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

export const SourceControlWritingStyleMode = Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type SourceControlWritingStyleMode = typeof SourceControlWritingStyleMode.Type;

export const SourceControlWritingStyleSettings = Schema.Struct({
  mode: SourceControlWritingStyleMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("repo_conventions" as const)),
  ),
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  followChangeRequestTemplates: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
});
export type SourceControlWritingStyleSettings = typeof SourceControlWritingStyleSettings.Type;

const LegacySourceControlWritingStyle = TrimmedString.pipe(
  Schema.decodeTo(
    Schema.toType(SourceControlWritingStyleSettings),
    SchemaTransformation.transform({
      decode: (value): SourceControlWritingStyleSettings => ({
        mode: value.length > 0 ? "custom" : "repo_conventions",
        customInstructions: value,
        followChangeRequestTemplates: true,
      }),
      encode: (value) => value.customInstructions,
    }),
  ),
);

// The struct member comes first so encoding uses its defaulted fields: the server strips
// default sub-fields before writing settings.json, and a toType target would reject them.
const SourceControlWritingStyleSetting = Schema.Union([
  SourceControlWritingStyleSettings,
  LegacySourceControlWritingStyle,
]);

export const BranchNamingMode = Schema.Literals(["static", "semantic", "custom"]);
export type BranchNamingMode = typeof BranchNamingMode.Type;

export interface BranchNamingOptions {
  mode: BranchNamingMode;
  prefix: string;
  instructions: string;
}

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.seconds(30);
export const DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL = Duration.minutes(5);

export const BackgroundActivityProfile = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
]);
export type BackgroundActivityProfile = typeof BackgroundActivityProfile.Type;
export const DEFAULT_BACKGROUND_ACTIVITY_PROFILE: BackgroundActivityProfile = "balanced";

export const BackgroundActivityProfileSelection = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
  "custom",
]);
export type BackgroundActivityProfileSelection = typeof BackgroundActivityProfileSelection.Type;

export const BackgroundActivityOverrides = Schema.Struct({
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorActiveInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorIdleInterval: Schema.optionalKey(Schema.DurationFromMillis),
  pauseWhenHostLocked: Schema.optionalKey(Schema.Boolean),
  pauseWhenHostLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenClientLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenOnBattery: Schema.optionalKey(Schema.Boolean),
});
export type BackgroundActivityOverrides = typeof BackgroundActivityOverrides.Type;

export const BackgroundActivitySettings = Schema.Struct({
  schemaVersion: Schema.Literal(1).pipe(Schema.withDecodingDefault(Effect.succeed(1 as const))),
  profile: BackgroundActivityProfileSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  baseProfile: Schema.optionalKey(BackgroundActivityProfile),
  overrides: BackgroundActivityOverrides.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type BackgroundActivitySettings = typeof BackgroundActivitySettings.Type;

export const ResponseStreamingMode = Schema.Literals(["turn", "paragraph"]);
export type ResponseStreamingMode = typeof ResponseStreamingMode.Type;

/** `on-request`: agents report only when the user asks. `auto`: they also report on their own. */
export const AgentFeedbackMode = Schema.Literals(["off", "on-request", "auto"]);
export type AgentFeedbackMode = typeof AgentFeedbackMode.Type;

const StorageRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
);
const SettledWorktreeRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3650 })),
);

export const WorktreeKeepWhen = Schema.Literals([
  "any-local-files",
  "uncommitted-changes",
  "tracked-changes",
]);
export type WorktreeKeepWhen = typeof WorktreeKeepWhen.Type;

export const WorktreeCleanupRules = Schema.Struct({
  worktreeKeepWhen: WorktreeKeepWhen.pipe(
    Schema.withDecodingDefault(Effect.succeed("uncommitted-changes")),
  ),
  worktreeAfterDays: StorageRetentionDays,
  worktreeSettledAfterDays: SettledWorktreeRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  worktreeOnMerge: Schema.Boolean,
  worktreeOnDelete: Schema.Boolean,
  worktreeUnchanged: Schema.Boolean,
});
export type WorktreeCleanupRules = typeof WorktreeCleanupRules.Type;

export const WorktreeCleanup = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("off") }),
    Schema.Struct({ mode: Schema.Literal("custom"), rules: WorktreeCleanupRules }),
  ]),
);
export type WorktreeCleanup = typeof WorktreeCleanup.Type;

const PROVIDER_FAILOVER_MODEL_SELECTIONS_MAX = 8;
export const ProviderFailoverModelSelections = Schema.Array(ModelSelection).check(
  Schema.isMaxLength(PROVIDER_FAILOVER_MODEL_SELECTIONS_MAX),
);
export type ProviderFailoverModelSelections = typeof ProviderFailoverModelSelections.Type;

export const PROJECT_SCOPED_SERVER_SETTING_KEYS = [
  "worktreeCleanup",
  "defaultModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "defaultAutoPull",
  "defaultProjectScripts",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "textGenerationModelSelection",
  "threadTitleInstructions",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "reviewGuideInstructions",
  "sourceControlWritingStyle",
  "removeAgentCreditsOnMerge",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "pullRequestMergeMethod",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "sidebarAutoSettleKeepPullRequests",
  "continueThreadsAfterServerUpdate",
  "responseStreamingMode",
  "speechProjectCustomWords",
  "mcpServers",
  "disabledSkills",
] as const;
export type ProjectScopedServerSettingKey = (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number];

export const ProjectProviderInstanceOverride = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type ProjectProviderInstanceOverride = typeof ProjectProviderInstanceOverride.Type;

/** Absent keys inherit; null is a value for nullable settings.
 * providerInstances overrides fields per instance; other keys replace the whole setting. */
export const ProjectSettingsOverrides = Schema.Struct({
  worktreeCleanup: Schema.optionalKey(WorktreeCleanup),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: ForwardCompatibleOptional(WorktreeSubmodules),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  textGenerationModelSelection: Schema.optionalKey(ModelSelection),
  threadTitleInstructions: Schema.optionalKey(TrimmedString),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideInstructions: Schema.optionalKey(TrimmedString),
  sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSetting),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  speechProjectCustomWords: Schema.optionalKey(SpeechCustomWords),
  providerInstances: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ProjectProviderInstanceOverride),
  ),
  // Sparse: merged per name over the environment's value, not a replacement.
  mcpServers: ForwardCompatibleOptional(McpServerProjectOverrides),
  disabledSkills: ForwardCompatibleOptional(DisabledSkillsProjectOverride),
} satisfies Record<ProjectScopedServerSettingKey | "providerInstances", unknown>);
export type ProjectSettingsOverrides = typeof ProjectSettingsOverrides.Type;

// Whole-entry writers must round-trip unknown keys; keep the type closed to catch misspellings.
export const keepUnknownOverrideKeys = <Entry extends Schema.Struct<Schema.Struct.Fields>>(
  entry: Entry,
): Schema.Codec<
  Entry["Type"],
  Entry["Encoded"],
  Entry["DecodingServices"],
  Entry["EncodingServices"]
> => Schema.StructWithRest(entry, [Schema.Record(Schema.String, Schema.Unknown)]);

/** True if null stores an override; otherwise null removes it. */
export function isNullableProjectSettingsOverride(key: ProjectScopedServerSettingKey): boolean {
  return NULLABLE_PROJECT_SETTINGS_OVERRIDES.has(key);
}
const NULLABLE_PROJECT_SETTINGS_OVERRIDES: ReadonlySet<ProjectScopedServerSettingKey> = new Set<
  {
    [K in ProjectScopedServerSettingKey]: null extends ProjectSettingsOverrides[K] ? K : never;
  }[ProjectScopedServerSettingKey]
>([
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "pullRequestMergeMethod",
  "sidebarAutoSettleAfterDays",
]);

/** Free bytes from which a database is worth reclaiming, offline or by faster automatic shrinking. */
export const DATABASE_COMPACTION_RECOMMENDED_BYTES = 1024 ** 3;

export const DatabaseStorageStatus = Schema.Struct({
  databaseBytes: Schema.Number,
  /** Free pages inside the file that an offline VACUUM (or incremental auto_vacuum) returns to disk. */
  reclaimableBytes: Schema.Number,
  /** False on databases created before incremental auto_vacuum; `t3 doctor` converts them. */
  incrementalVacuumEnabled: Schema.Boolean,
  /** Run on the host while offline. */
  compactCommand: Schema.String,
  /** The server can run the repair itself: the desktop app or background service restarts it. */
  canReclaim: Schema.optionalKey(Schema.Boolean),
  /** Like `canReclaim`, for databases that shrink on their own. Older servers refuse those. */
  canReclaimIncremental: Schema.optionalKey(Schema.Boolean),
  /** Why the last repair started from Settings failed. */
  reclaimFailure: Schema.optionalKey(Schema.String),
});
export type DatabaseStorageStatus = typeof DatabaseStorageStatus.Type;

export class DatabaseReclaimError extends Schema.TaggedError<DatabaseReclaimError>()(
  "DatabaseReclaimError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

export function shouldRecommendDatabaseCompaction(status: DatabaseStorageStatus): boolean {
  return status.reclaimableBytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES;
}

/** Whether the server can run the repair itself. Otherwise `compactCommand` runs it on the host. */
export function canReclaimDatabase(status: DatabaseStorageStatus): boolean {
  return (
    (status.incrementalVacuumEnabled ? status.canReclaimIncremental : status.canReclaim) === true
  );
}

/** Offline minutes the repair takes, at 30 s per GiB of live data (a BB-1 NVMe disk took 21 s). */
export function databaseReclaimMinutes(status: DatabaseStorageStatus): number {
  const liveGiB = (status.databaseBytes - status.reclaimableBytes) / 1024 ** 3;
  return Math.max(1, Math.ceil(liveGiB / 2));
}

export const StorageCleanupReportEntry = Schema.Struct({
  kind: Schema.Literals(["worktree", "browser-artifacts", "logs"]),
  outcome: Schema.Literals(["removed", "kept", "failed"]),
  reason: Schema.String,
  path: Schema.NullOr(Schema.String),
  projectPath: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  threadId: Schema.NullOr(ThreadId),
  threadTitle: Schema.NullOr(Schema.String),
  bytes: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  files: Schema.NullOr(Schema.Number).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Space freed inside a worktree that was kept; `bytes` is the size of what was removed. */
  bytesFreed: Schema.optionalKey(Schema.Number),
});
export type StorageCleanupReportEntry = typeof StorageCleanupReportEntry.Type;
export const StorageCleanupReport = Schema.Struct({
  trigger: Schema.Literals(["automatic", "manual"]),
  startedAt: Schema.String,
  finishedAt: Schema.String,
  entries: Schema.Array(StorageCleanupReportEntry),
  counts: Schema.Struct({ removed: Schema.Number, kept: Schema.Number, failed: Schema.Number }),
  omittedCount: Schema.Number,
  bytesFreed: Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
});
export type StorageCleanupReport = typeof StorageCleanupReport.Type;

export const StorageCleanupSettings = Schema.Struct({
  worktreeKeepWhen: WorktreeKeepWhen.pipe(
    Schema.withDecodingDefault(Effect.succeed("uncommitted-changes")),
  ),
  worktreeAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  worktreeSettledAfterDays: SettledWorktreeRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  worktreeOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeOnDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeUnchanged: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  browserArtifactsAfterDays: StorageRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  logsAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type StorageCleanupSettings = typeof StorageCleanupSettings.Type;

export const DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT = 500;
const MAX_WORKFLOW_SKIPPED_RUNS_KEPT = 10_000;
const WorkflowSkippedRunsKept = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: MAX_WORKFLOW_SKIPPED_RUNS_KEPT }),
);

const UsageHistoryRetentionDays = Schema.Union([
  Schema.Int.check(Schema.isGreaterThan(0)),
  Schema.Literal("unlimited"),
]);

const CloudSpeechCredential = SettingsSecretValue.pipe(
  Schema.withDecodingDefault(Effect.succeed("")),
);
export const CloudSpeechCredentials = Schema.Struct({
  openai: CloudSpeechCredential,
  xai: CloudSpeechCredential,
  openrouter: CloudSpeechCredential,
  elevenlabs: CloudSpeechCredential,
});

// Release builds bake in the org's relay; the server and web bundles both define these so their
// defaults, and so the sparse-settings digest, stay equal.
declare const __TRUCODE_TEAM_RELAY_URL__: string | undefined;
declare const __TRUCODE_TEAM_RELAY_TRUSPHERE_URL__: string | undefined;
const BUILT_IN_TEAM_RELAY_URL =
  typeof __TRUCODE_TEAM_RELAY_URL__ === "undefined" ? "" : __TRUCODE_TEAM_RELAY_URL__;
const BUILT_IN_TEAM_RELAY_TRUSPHERE_URL =
  typeof __TRUCODE_TEAM_RELAY_TRUSPHERE_URL__ === "undefined"
    ? ""
    : __TRUCODE_TEAM_RELAY_TRUSPHERE_URL__;
/** Whether this build ships with the org's relay, so Messaging settings hide its URLs. */
export const TEAM_RELAY_BUILT_IN = BUILT_IN_TEAM_RELAY_URL !== "";

export const CodexMcpToolApproval = Schema.Struct({
  projectId: ProjectId,
  instanceId: ProviderInstanceId,
  server: Schema.Literals(["t3-code", "t3-code-direct"]),
  tool: TrimmedNonEmptyString,
});
export type CodexMcpToolApproval = typeof CodexMcpToolApproval.Type;

export function codexMcpToolApprovalKey(approval: CodexMcpToolApproval): string {
  return JSON.stringify([approval.projectId, approval.instanceId, approval.server, approval.tool]);
}

export const ServerSettings = Schema.Struct({
  // Null means unmigrated; empty is authoritative and must not resurrect cleared preferences.
  favorites: Schema.NullOr(ModelFavorites).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  providerModelPreferences: Schema.NullOr(ProviderModelPreferences).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  worktreeCleanup: WorktreeCleanup.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  storageCleanup: StorageCleanupSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(StorageCleanupSettings)({}))),
  ),

  worktreesDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Prepare new worktrees while typing or, on macOS, clone them from a cached checkout. */
  fastWorktreeCheckout: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Labs: deletes tool calls and reasoning of idle threads, and tool output from before a compaction. */
  deleteOldToolCalls: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Server-maintained history keeps old worktrees eligible for cleanup and review diffs. */
  previousWorktreesDirectories: Schema.Array(TrimmedString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  responseStreamingMode: ResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  /** Crash pop-ups and Report a problem send to TruSphere Work. */
  problemReportsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  agentFeedback: Schema.Struct({
    mode: AgentFeedbackMode.pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("on-request" as const)),
    ),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** This host's telemetry choice. Set it through `server.setTelemetryTier`, which checks locks. */
  telemetryTier: SavedTelemetryTier,
  telemetryTierUpdatedAt: Schema.optionalKey(IsoDateTime),
  /** Read it with `tandemTelemetrySnoozeEnd`. Set it through `server.snoozeTandemTelemetry`. */
  tandemTelemetrySnoozedUntil: Schema.NullOr(IsoDateTime).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  autoUpdateProviders: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  continueThreadsAfterServerUpdate: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /** Holds an OS sleep inhibitor while any run is active; closing a laptop lid still sleeps it. */
  keepAwakeWhileAgentsWork: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Only while the server runs with the `desktop_control` feature flag. */
  enableDesktopControl: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** The pill sends speech only once the engine has finished a sentence and the speaker pauses. */
  desktopControlCarefulVoice: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Experimental: Tandem starts on speech while it is spoken. */
  desktopControlRealtimeVoice: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** Tandem as a live session instead of a thread (docs/internals/26_tandem-turns-redesign.md). */
  tandemLiveSession: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Voice backend for the Tandem pill: Apple on-device speech or TruSphere-managed Gemini Live. */
  desktopControlVoiceProvider: TandemVoiceProvider.pipe(
    Schema.withDecodingDefault(Effect.succeed("apple" as const)),
  ),
  /** Reads every tandem_speak_reply aloud; off, only replies sent with `aloud` are read. */
  tandemVoiceReplies: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Who reads Tandem's replies aloud; Kokoro downloads on first use. */
  tandemVoiceEngine: TandemReplyEngine.pipe(
    Schema.withDecodingDefault(Effect.succeed("apple" as const)),
  ),
  tandemVoiceKokoroVoice: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed(TANDEM_KOKORO_DEFAULT_VOICE)),
  ),
  tandemVoiceSpeed: TandemVoiceSpeed.pipe(Schema.withDecodingDefault(Effect.succeed(1))),
  /**
   * Use the signed-in TruSphere account to proxy click-finder lookups when no custom URL is set, or
   * when the one that is set does not answer.
   * On by default so signed-in Hub users outside the office network can click by description.
   */
  desktopControlClickFinderViaTruSphere: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * A Holo-3.1 click finder behind an OpenAI-style API, such as `http://host:8091`; empty falls
   * back to TruSphere when signed in and `desktopControlClickFinderViaTruSphere` is on. See
   * docs/internals/19_desktop-control.md.
   */
  desktopControlClickFinderUrl: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  desktopControlClickFinderKey: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    secretSetting,
  ),
  /**
   * Frames a second of the active display that the Mac sends the click finder while the pill's mic
   * is on; 0 sends none. Defaults to 2 fps when a click finder is configured.
   */
  desktopControlStreamFps: Schema.Literals([0, 1, 2]).pipe(
    Schema.withDecodingDefault(Effect.succeed(2 as const)),
  ),
  /** Shares what Tandem threads learn about this Mac with later ones. */
  tandemMemoryEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Agents' tests, checks, builds and installs take turns across threads, as many at once as free
   * memory allows; the rest pause until then. macOS only.
   */
  heavyRunQueueEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Persistent Tandem task ledger, completion pings, and long-answer reader card. */
  tandemTaskLedgerEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** What The Hub does when an agent's processes use too much memory. */
  memoryMonitorMode: MemoryMonitorMode.pipe(Schema.withDecodingDefault(Effect.succeed("off"))),
  /** Offers the `tandem_*` screen, window and tab tools (docs/internals/23_tandem-core-tools.md). */
  tandemExtendedToolsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Named desktop routines and screen captures to files, as agent tools. */
  tandemRoutinesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Pill answers about something on screen are also drawn beside it. */
  tandemAnswerOnScreen: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** How the agent's cursor looks on this Mac; the helper derives every shade from the colour. */
  tandemCursorStyle: TandemCursorStyle.pipe(Schema.withDecodingDefault(Effect.succeed("named"))),
  tandemCursorColor: TandemCursorColor.pipe(
    Schema.withDecodingDefault(Effect.succeed(TANDEM_CURSOR_DEFAULT_COLOR)),
  ),
  /** Markdown that agents read at their first look each turn; see TANDEM_MEMORY_DEFAULT. */
  tandemMemory: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed(TANDEM_MEMORY_DEFAULT)),
  ),
  /**
   * The vision model that looks and clicks for `desktop_step`; null leaves the tool off. A model
   * API from Settings > Providers. See docs/internals/20_tandem-planner-actor.md.
   */
  desktopControlActorModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** The model for threads the Tandem pill starts; null uses the default model. */
  desktopControlPlannerModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** New T3 Connect device keys wait for approval from someone already trusted here. */
  requireConnectDeviceApproval: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),

  enableAgentBrowserAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Lets clients reach this machine's loopback ports over `/api/preview/tunnel`. */
  enablePreviewTunnel: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  cloudSpeechCredentials: CloudSpeechCredentials.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({ openai: "", xai: "", openrouter: "", elevenlabs: "" }),
    ),
  ),
  speechModelId: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed("handy-computer/parakeet-unified-en-0.6b-gguf")),
  ),
  speechAcceleration: SpeechAcceleration.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  speechModelUnloadTimeout: SpeechModelUnloadTimeout.pipe(
    Schema.withDecodingDefault(Effect.succeed("min_15")),
  ),
  // Vocabulary shared by everyone who dictates in a project; it lives with the project's environment.
  speechProjectCustomWords: SpeechCustomWords.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  // Null follows textGenerationModelSelection; a selection pins transcript cleanup to its own model.
  speechPostProcessingModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  projectAgentBrowserAccessOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultAutoPull: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  defaultProjectScripts: Schema.Array(ProjectScript).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  projectScriptOverrides: Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  projectAutoPullOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  fallbackModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  defaultRuntimeMode: RuntimeMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE)),
  ),

  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(ProjectSettingsOverrides),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Fold once so restarts cannot undo later UI resets. */
  projectSettingsFolded: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Rename old default provider names once so users can choose them again. */
  providerDisplayNamesMigrated: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),

  enableAgentDeviceAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Enabling the Device panel must not grant providers device control. */
  enableDeviceSupport: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deviceOnboardingCompleted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  githubStarPromptDismissed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deviceHosts: SshDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  easDeviceHosts: EasDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  simlockDeviceHosts: SimlockDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  sidebarAutoSettleAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)),
  ),
  compactIdleThreads: LegacyCompactIdleThreads.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  idleCompaction: Schema.optionalKey(IdleCompactionMode),
  snoozeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  autoResumeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** A thread whose provider hits a limit moves to the next fallback and resends its turn. */
  providerFailoverEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** The fallback order for threads; empty means the other signed-in providers in settings order. */
  providerFailoverModelSelections: ProviderFailoverModelSelections.pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  snoozePresets: SnoozePresetSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNOOZE_PRESETS)),
  ),
  /** Clients hide threads with these tags while `hideTaggedThreads` is on. Bad entries drop alone, so a hand edit cannot reset settings. */
  hiddenThreadTags: Schema.Array(Schema.Unknown).pipe(
    Schema.decodeTo(
      Schema.Array(Schema.String),
      SchemaTransformation.transform<ReadonlyArray<string>, ReadonlyArray<unknown>>({
        decode: (values) => values.filter((value) => typeof value === "string"),
        encode: (values) => values,
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  hideTaggedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Beta: guest links for this machine's threads. Off refuses new links and pauses existing ones. */
  guestSharingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Beta: thread groups, for this machine's threads on every client and for its agents. Off hides
   * groups and refuses agent edits; threads keep their group.
   */
  threadGroupsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Beta: durable workflows from the workflows folder of the T3 home. Off runs none of them. */
  workflowsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Labs: the Studio surface (Craft apps) and its agent tools. Off hides both. */
  studioEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Labs: the design pattern catalog (recorded interaction and motion patterns) as agent tools. On by default; off hides them. */
  designCatalogEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Labs: agents answer informational or interactive replies with OpenUI blocks, and chat draws
   * them as cards, tables, steps and forms. On by default; off teaches agents nothing and shows
   * blocks as code.
   */
  openUiEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Labs: named bots whose turns run as threads here. Off refuses every bot call and wake; bots are kept. */
  botsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** The mode a new bot's turns start in; owners change it per bot. Bots default to full access. */
  botsDefaultRuntimeMode: RuntimeMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("full-access")),
  ),
  /** Whether a bot's proactive check first asks Kev if anything warrants a turn; fails open. */
  botsProactiveGate: BotsProactiveGate.pipe(Schema.withDecodingDefault(Effect.succeed("kev"))),
  /**
   * Team bots with a `trusphereBotId` in their Slack app take Slack events from TruSphere's inbox
   * while TruSphere receives them, and stop Socket Mode once its cutover is `completed`.
   */
  botsSlackTruSphereInbox: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** A Kev server's base URL, such as `http://127.0.0.1:8009`; empty means Kev through TruSphere. */
  kevUrl: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  kevModel: TrimmedNonEmptyString.pipe(Schema.withDecodingDefault(Effect.succeed("kev-latest"))),
  /** The engage probability at or above which a gated bot wakes. */
  kevEngageThreshold: KevEngageThreshold.pipe(Schema.withDecodingDefault(Effect.succeed(0.5))),
  kevApiKey: SettingsSecretValue.pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
    secretSetting,
  ),
  /** The Team Relay's wss:// URL; Messaging is on whenever it is set. */
  teamRelayUrl: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed(BUILT_IN_TEAM_RELAY_URL)),
  ),
  /** The Google OAuth web client id the relay accepts; empty hides Google sign-in. */
  teamRelayGoogleClientId: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** TruSphere's https URL, whose Google login binds this server's key; empty hides that sign-in. */
  teamRelayTruSphereUrl: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed(BUILT_IN_TEAM_RELAY_TRUSPHERE_URL)),
  ),
  /** Keep a tunnel to the Team Relay open, so this person's phone can reach this server. */
  teamRelayRemoteAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Shared server mode (docs/internals/27_shared-factory-server.md): authenticates authorized
   * teammates as distinct `user:<email>` sessions, auto-provisions isolated per-user provider
   * instances, and isolates personal subscriptions from the dedicated factory subscription pool.
   */
  sharedEnvironment: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Accept Tailscale Serve identity headers on loopback for `sharedEnvironmentAllowedEmails`. */
  sharedEnvironmentTailscaleAuth: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** Authorized emails for direct Tailscale identity sign-in on a shared server. */
  sharedEnvironmentAllowedEmails: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Allow engineers on a shared server to pick dedicated `factory` provider instances interactively. */
  sharedEnvironmentAllowInteractiveFactorySubscription: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** Provider drivers auto-provisioned per user on first connect to a shared server. */
  sharedEnvironmentUserDrivers: Schema.Array(ProviderDriverKind).pipe(
    Schema.withDecodingDefault(
      Effect.succeed([
        ProviderDriverKind.make("claudeAgent"),
        ProviderDriverKind.make("codex"),
        ProviderDriverKind.make("antigravity"),
      ]),
    ),
  ),
  /** Send read receipts, and see others'; off is reciprocal (docs/operations/messaging-presence-and-receipts.md). */
  messagingReadReceipts: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Fetch and show previews of links in Ping messages, while `pingFeatures.linkPreviews` is on. */
  messagingLinkPreviews: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Do Not Disturb: others see it as this person's presence, and Messaging stops notifying. */
  messagingDoNotDisturb: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Shows this person as away until they take it back (Ping's `/away` and `/active`). */
  messagingAway: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Set when a custom status turned Do Not Disturb on, with that status's expiry; the status
   * clearing or lapsing turns it back off. Also holds a timed Do Not Disturb's end. `null` when
   * Do Not Disturb is the person's own, with no end.
   */
  messagingDoNotDisturbFromStatus: Schema.NullOr(MessagingDoNotDisturbFromStatus).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Ping's 0.5.0 features (Labs), each off until a person turns it on. */
  pingFeatures: PingFeatures.pipe(
    Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(PingFeatures)({}))),
  ),
  /** Skipped top-level runs kept per workflow; older ones are deleted. */
  workflowSkippedRunsKept: WorkflowSkippedRunsKept.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT)),
  ),
  /** Claude and Codex predict the next prompt after completed turns. On unless stored false; see `ServerSettingsFullWire`. Codex follows a change at once; open Claude threads after they restart. */
  promptSuggestionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Beta: harnesses compact a thread's context beside the turn. Codex threads follow a change at their next turn. */
  backgroundCompactionEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** T3 Code's command servers that start with every session; the others start on first use. */
  eagerMcpServers: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** MCP servers whose sign-in notice the user turned off; new threads no longer show it. */
  dismissedMcpSignIns: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** MCP servers from the agents' own configs that T3's agent sessions skip, by name. */
  disabledAgentMcpServers: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  sidebarAutoSettleKeepPullRequests: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  sidebarAutoSettleOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  backgroundActivity: BackgroundActivitySettings,

  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  providerHealthRefreshInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL)),
    ),
  ),
  backgroundActivityProfile: BackgroundActivityProfile.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  defaultTheme: DefaultThemePreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Distinguishes repeated sets of the same theme so clients apply each one. */
  defaultThemeSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  defaultAppearance: DefaultAppearancePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed("" as const)),
  ),
  defaultAppearanceSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  /** A sidebar row layout clients adopt once per set, like the default theme. Empty is the stock layout. */
  defaultSidebarRowLayout: Schema.Record(Schema.String, Schema.Array(Schema.String)).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultSidebarRowLayoutSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  environmentIcon: ForwardCompatibleNullable(EnvironmentMachineKind).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Empty uses the machine's name. */
  environmentName: EnvironmentName.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Null inherits t3.json, then local; omit it on the wire for older clients requiring a literal. */
  defaultThreadEnvMode: OmittedWhenNull(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /** Null inherits t3.json, then recursive; unknown values decode to null for older clients. */
  worktreeSubmodules: ForwardCompatibleNullable(WorktreeSubmodules).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Clones default to `<addProjectBaseDirectory>/<host>/<owner>/<repo>`, like ghq. */
  ghqCloneLayout: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TEXT_GENERATION_SELECTION)),
  ),
  threadTitleInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  branchNamingMode: BranchNamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("static" as const)),
  ),
  branchNamePrefix: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("t3"))),
  branchNameInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  removeAgentCreditsOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  sourceControlWritingStyle: SourceControlWritingStyleSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  sourceControlWriterModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  reviewGuidesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  reviewGuideModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  reviewGuideInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),

  pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),

  // Schema.Unknown preserves unknown-driver configs across versions; see providerInstance.ts.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sourceControlHosts: Schema.Record(Schema.String, SourceControlHostSettings).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Hosts the add and publish project pickers offer, by kind. An unset host is off, except the default one. */
  offeredSourceControlProviders: Schema.Record(Schema.String, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  // User-chosen ids preserve rows across edits; undecodable entries round-trip untouched.
  usageLimitSources: Schema.Record(UsageLimitSourceId, UsageLimitSourceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  textGenerators: Schema.Record(ProviderInstanceId, TextGeneratorConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  secretProviders: Schema.Record(SecretProviderId, SecretProviderConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),

  usageHistoryRetentionDays: UsageHistoryRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(92)),
  ),

  usagePriceOverrides: Schema.Record(TrimmedNonEmptyString, UsageModelPriceOverride).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),

  usageModelAliases: Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),

  /** Sent by the Usage tab with each summary request to this environment; edit in settings.json. Invalid values are ignored. */
  usageModelFilter: ForwardCompatibleOptional(UsageModelFilter),
  /** MCP servers T3 adds to every provider session, keyed by server name. */
  mcpServers: McpServers.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  codexMcpToolApprovals: Schema.Array(CodexMcpToolApproval).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Skill names hidden from every agent on this environment. */
  disabledSkills: DisabledSkills.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

/**
 * Full settings as a server sends them. Servers older than prompt suggestions omit that key and
 * lack its RPC, so a missing key stays off. Sparse settings keep the `ServerSettings` default.
 */
export const ServerSettingsFullWire = ServerSettings.mapFields((fields) => ({
  ...fields,
  promptSuggestionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
}));

export const SparseServerSettings = Schema.Record(Schema.String, Schema.Unknown);
export type SparseServerSettings = typeof SparseServerSettings.Type;

export const ServerSettingsWirePatch = Schema.Struct({
  set: SparseServerSettings,
  reset: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ServerSettingsWirePatch = typeof ServerSettingsWirePatch.Type;

const ServerSettingsJsonCodec = Schema.toCodecJson(ServerSettings);
const encodeServerSettingsJson = Schema.encodeSync(ServerSettingsJsonCodec);
const decodeServerSettingsJson = Schema.decodeUnknownSync(ServerSettingsJsonCodec);
const ENCODED_DEFAULT_SERVER_SETTINGS = encodeServerSettingsJson(
  DEFAULT_SERVER_SETTINGS,
) as Readonly<Record<string, unknown>>;

const SPARSE_NESTED_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "storageCleanup",
  "agentFeedback",
  "cloudSpeechCredentials",
  "observability",
  "sourceControlWritingStyle",
]);

const LEGACY_PROJECT_OVERRIDE_KEYS = [
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
] as const;

/** Compiled defaults digest gating sparse wire settings; mismatches fall back to full settings. */
export const SERVER_SETTINGS_DEFAULTS_DIGEST = canonicalJsonDigest({
  defaults: ENCODED_DEFAULT_SERVER_SETTINGS,
  nested: [...SPARSE_NESTED_SETTINGS_KEYS].sort(),
  legacy: [...LEGACY_PROJECT_OVERRIDE_KEYS],
});

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  if (Array.isArray(left)) {
    const rightArray = right as ReadonlyArray<unknown>;
    if (left.length !== rightArray.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index], rightArray[index])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightRecord, key)) return false;
    if (!sameJsonValue(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function deriveLegacyProjectOverridesEncoded(projectSettingsOverrides: unknown): {
  readonly projectAgentBrowserAccessOverrides: Record<string, unknown>;
  readonly projectAutoPullOverrides: Record<string, unknown>;
  readonly projectScriptOverrides: Record<string, unknown>;
} {
  const projectAgentBrowserAccessOverrides: Record<string, unknown> = {};
  const projectAutoPullOverrides: Record<string, unknown> = {};
  const projectScriptOverrides: Record<string, unknown> = {};
  if (isPlainJsonRecord(projectSettingsOverrides)) {
    for (const [projectId, rawEntry] of Object.entries(projectSettingsOverrides)) {
      if (!isPlainJsonRecord(rawEntry)) continue;
      if (rawEntry.enableAgentBrowserAccess !== undefined) {
        projectAgentBrowserAccessOverrides[projectId] = rawEntry.enableAgentBrowserAccess;
      }
      if (rawEntry.defaultAutoPull !== undefined) {
        projectAutoPullOverrides[projectId] = rawEntry.defaultAutoPull;
      }
      if (rawEntry.defaultProjectScripts !== undefined) {
        projectScriptOverrides[projectId] = rawEntry.defaultProjectScripts;
      }
    }
  }
  return {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
  };
}

function stripDefaultEncodedServerSettings(
  encoded: Readonly<Record<string, unknown>>,
): SparseServerSettings {
  const derivedLegacy = deriveLegacyProjectOverridesEncoded(encoded.projectSettingsOverrides);
  const sparse: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(encoded)) {
    if (value === undefined) continue;
    if (
      key === "projectAgentBrowserAccessOverrides" ||
      key === "projectAutoPullOverrides" ||
      key === "projectScriptOverrides"
    ) {
      if (!sameJsonValue(value, derivedLegacy[key])) {
        sparse[key] = value;
      }
      continue;
    }
    const defaultValue = ENCODED_DEFAULT_SERVER_SETTINGS[key];
    if (
      SPARSE_NESTED_SETTINGS_KEYS.has(key) &&
      isPlainJsonRecord(value) &&
      isPlainJsonRecord(defaultValue)
    ) {
      const nested: Record<string, unknown> = {};
      for (const [subKey, subValue] of Object.entries(value)) {
        if (subValue !== undefined && !sameJsonValue(subValue, defaultValue[subKey])) {
          nested[subKey] = subValue;
        }
      }
      if (Object.keys(nested).length > 0) {
        sparse[key] = nested;
      }
      continue;
    }
    if (!sameJsonValue(value, defaultValue)) {
      sparse[key] = value;
    }
  }
  return sparse;
}

function hydrateSparseEncodedServerSettings(sparse: SparseServerSettings): Record<string, unknown> {
  const derivedLegacy = deriveLegacyProjectOverridesEncoded(sparse.projectSettingsOverrides);
  // Sparse replies decode through `ServerSettingsFullWire`, whose missing key means an old server.
  const hydrated: Record<string, unknown> = {
    promptSuggestionsEnabled: DEFAULT_SERVER_SETTINGS.promptSuggestionsEnabled,
    ...sparse,
  };
  for (const key of LEGACY_PROJECT_OVERRIDE_KEYS) {
    if (!Object.hasOwn(hydrated, key) && Object.keys(derivedLegacy[key]).length > 0) {
      hydrated[key] = derivedLegacy[key];
    }
  }
  return hydrated;
}

export function encodeSparseServerSettings(settings: ServerSettings): SparseServerSettings {
  return stripDefaultEncodedServerSettings(
    encodeServerSettingsJson(settings) as Readonly<Record<string, unknown>>,
  );
}

export function decodeSparseServerSettings(sparse: SparseServerSettings): ServerSettings {
  return decodeServerSettingsJson(hydrateSparseEncodedServerSettings(sparse));
}

export function diffServerSettingsWire(
  previous: ServerSettings,
  next: ServerSettings,
): ServerSettingsWirePatch {
  const previousSparse = encodeSparseServerSettings(previous);
  const nextSparse = encodeSparseServerSettings(next);
  const set: Record<string, unknown> = {};
  const reset: Array<string> = [];
  for (const [key, value] of Object.entries(nextSparse)) {
    if (!Object.hasOwn(previousSparse, key) || !sameJsonValue(previousSparse[key], value)) {
      set[key] = value;
    }
  }
  for (const key of Object.keys(previousSparse)) {
    if (!Object.hasOwn(nextSparse, key)) {
      reset.push(key);
    }
  }
  return reset.length > 0 ? { set, reset } : { set };
}

export function applyServerSettingsWirePatch(
  current: ServerSettings,
  patch: ServerSettingsWirePatch,
): ServerSettings {
  const nextSparse: Record<string, unknown> = { ...encodeSparseServerSettings(current) };
  if (patch.reset !== undefined) {
    for (const key of patch.reset) {
      delete nextSparse[key];
    }
  }
  for (const [key, value] of Object.entries(patch.set)) {
    nextSparse[key] = value;
  }
  return decodeSparseServerSettings(nextSparse);
}

// `toCodecJson` turns `Schema.Unknown` into a recursive JSON check of the whole tree.
const ParsedJsonSettings = Schema.declare((_: unknown): _ is unknown => true, {
  toCodecJson: () => undefined,
});

const ServerSettingsWireSchema = ServerSettingsFullWire.mapFields((fields) => ({
  ...fields,
  sparseWire: Schema.optionalKey(Schema.Literal(true)),
}));
const ServerSettingsWireJsonCodec = Schema.toCodecJson(ServerSettingsWireSchema);
type EncodedServerSettingsWire = typeof ServerSettingsWireJsonCodec.Encoded;

/** Opt-in sparse wire envelope for `server.updateSettings`; decodes transparently to `ServerSettings`. */
export const ServerSettingsUpdateResult = ParsedJsonSettings.pipe(
  Schema.decodeTo(ServerSettingsWireJsonCodec, {
    decode: SchemaGetter.transform((raw: unknown): EncodedServerSettingsWire => {
      if (
        isPlainJsonRecord(raw) &&
        raw._tag === "SparseServerSettings" &&
        isPlainJsonRecord(raw.settings)
      ) {
        return hydrateSparseEncodedServerSettings(raw.settings) as EncodedServerSettingsWire;
      }
      return raw as EncodedServerSettingsWire;
    }),
    encode: SchemaGetter.transform((encoded: EncodedServerSettingsWire): unknown => {
      if (isPlainJsonRecord(encoded) && encoded.sparseWire === true) {
        const { sparseWire: _sparseWire, ...rest } = encoded;
        return {
          _tag: "SparseServerSettings" as const,
          settings: stripDefaultEncodedServerSettings(rest),
        };
      }
      return encoded;
    }),
  }),
);

export const providerInstanceConfigEnabledFlag = (config: unknown): boolean | undefined => {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return undefined;
  }
  const enabled = (config as { readonly enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
};

// Must match each driver's enabled decoding default.
const DEFAULT_DISABLED_PROVIDER_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "githubCopilot", "fx", "kiro", "muse", "pi", "opencode", "antigravity"].map((driver) =>
    ProviderDriverKind.make(driver),
  ),
);

const DEFAULT_ENABLED_DEFAULT_INSTANCES: ReadonlySet<ProviderInstanceId> = new Set(
  ["codex", "claudeAgent"].map((instanceId) => ProviderInstanceId.make(instanceId)),
);

const isUnconfiguredDefaultInstanceEnabled = (instanceId: ProviderInstanceId): boolean =>
  DEFAULT_ENABLED_DEFAULT_INSTANCES.has(instanceId);

const defaultEnabledForDriver = (driver: ProviderDriverKind): boolean =>
  !DEFAULT_DISABLED_PROVIDER_DRIVERS.has(driver);

export const resolveProviderInstanceEnabled = (
  instance: Pick<ProviderInstanceConfig, "driver" | "enabled" | "config">,
): boolean => {
  if (instance.driver === "grok") return false;
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  if (instance.enabled === false || configEnabled === false) {
    return false;
  }
  return instance.enabled ?? configEnabled ?? defaultEnabledForDriver(instance.driver);
};

export const resolveProjectProviderInstanceEnabled = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
): boolean => {
  const instanceConfig = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  if (instanceConfig?.driver === "grok") return false;
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (override !== undefined) return override;
  return instanceConfig !== undefined
    ? resolveProviderInstanceEnabled(instanceConfig)
    : isUnconfiguredDefaultInstanceEnabled(instanceId);
};

/**
 * A provider snapshot the connected server is actually running.
 * `availability` is absent on snapshots from before that field existed.
 */
export interface ReportedProvider {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly availability?: "available" | "unavailable" | undefined;
  readonly auth: { readonly status: string };
}

/**
 * This client retires the legacy Grok driver. An older server can still have it
 * signed in and ready. That snapshot outranks the retirement.
 */
const reportedLegacyGrokStillRuns = (provider: ReportedProvider): boolean =>
  provider.driver === "grok" &&
  provider.enabled &&
  provider.installed &&
  provider.availability !== "unavailable" &&
  // Older Grok drivers report "unknown" when the CLI authenticates through its own config.
  provider.auth.status !== "unauthenticated";

/** Settings enablement, except a live legacy Grok snapshot stays selectable. */
export const resolveReportedProviderEnabled = (
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  provider: ReportedProvider,
): boolean => {
  if (!reportedLegacyGrokStillRuns(provider)) {
    return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
  }
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]
          ?.enabled;
  if (override !== undefined) return override;
  const instance = Object.hasOwn(settings.providerInstances, provider.instanceId)
    ? settings.providerInstances[provider.instanceId]
    : undefined;
  return (
    instance?.enabled !== false && providerInstanceConfigEnabledFlag(instance?.config) !== false
  );
};

/** The text generator a selection names, if any; it takes precedence over a provider instance. */
export const textGeneratorForSelection = (
  settings: Pick<ServerSettings, "textGenerators">,
  instanceId: ProviderInstanceId,
): TextGeneratorConfig | undefined =>
  Object.hasOwn(settings.textGenerators, instanceId)
    ? settings.textGenerators[instanceId]
    : undefined;

/** Whether a text generation selection can run: an enabled text generator or provider instance. */
export const resolveTextGenerationSelectionEnabled = (
  settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "textGenerators"
  >,
  projectId: ProjectId | null,
  instanceId: ProviderInstanceId,
): boolean =>
  textGeneratorForSelection(settings, instanceId)?.enabled ??
  resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

type IdleCompactionSettings = Pick<ServerSettings, "compactIdleThreads" | "idleCompaction">;

/** The environment-wide idle compaction mode, from whichever field the settings carry. */
export const globalIdleCompaction = (settings: IdleCompactionSettings): IdleCompactionMode =>
  settings.idleCompaction ??
  (typeof settings.compactIdleThreads === "string"
    ? settings.compactIdleThreads
    : settings.compactIdleThreads
      ? "beforeCacheExpires"
      : "onReturn");

/** Sets the mode, and the legacy switch shipped clients still read alongside it. */
export const withIdleCompaction = <S extends IdleCompactionSettings>(
  settings: S,
  mode: IdleCompactionMode,
): S => ({ ...settings, idleCompaction: mode, compactIdleThreads: mode === "beforeCacheExpires" });

/** Whether a server reads modes, rather than only the boolean switch from before them. */
export const readsIdleCompactionModes = (settings: IdleCompactionSettings) =>
  settings.idleCompaction !== undefined || typeof settings.compactIdleThreads === "string";

/**
 * The patch that sets `mode` in the form the server's settings show it reads:
 * the mode for a server that has `idleCompaction` or kept the mode in the legacy
 * field, the boolean switch for a server from before modes.
 */
export const idleCompactionPatch = (settings: IdleCompactionSettings, mode: IdleCompactionMode) =>
  settings.idleCompaction !== undefined
    ? { idleCompaction: mode }
    : readsIdleCompactionModes(settings)
      ? { compactIdleThreads: mode }
      : { compactIdleThreads: mode === "beforeCacheExpires" };

export const resolveIdleCompaction = (
  settings: Pick<ServerSettings, "providerInstances" | "compactIdleThreads" | "idleCompaction">,
  instanceId: ProviderInstanceId,
): IdleCompactionMode => {
  const instance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  const override = decodeClaudeSettings(instance?.config ?? {}).pipe(
    Option.map((config) => config.idleCompaction),
    Option.getOrElse(() => "default" as const),
  );
  return override === "default" ? globalIdleCompaction(settings) : override;
};

export const ServerSettingsOperation = Schema.Literals([
  "normalize",
  "check-exists",
  "create-provider-instance",
  "read-file",
  "read-provider-history",
  "read-project-settings",
  "read-secret",
  "remove-secret",
  "remove-stale-secret",
  "write-secret",
  "write-secret-provider",
  "write-file",
  "prepare-directory",
  "write-managed-setting",
  "use-disallowed-provider",
]);
export type ServerSettingsOperation = typeof ServerSettingsOperation.Type;

/** Why a provider the administrator's policy leaves out cannot be used. */
export const disallowedProviderMessage = (organization: string | undefined, label: string) =>
  `${organization === undefined ? "Your organization" : `${organization}'s`} policy does not allow the ${label} provider.`;

export class ServerSettingsError extends Schema.TaggedError<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    operation: ServerSettingsOperation,
    providerInstanceId: Schema.optional(Schema.String),
    environmentVariable: Schema.optional(Schema.String),
    /** For `write-managed-setting`: the locked dot path and who manages it. */
    managedSetting: Schema.optional(Schema.String),
    managedBy: Schema.optional(Schema.String),
    /** For `use-disallowed-provider`: the provider's name as users know it. */
    providerLabel: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.operation === "write-managed-setting") {
      return `${this.managedSetting ?? "This setting"} is managed by ${this.managedBy ?? "your organization"} and cannot be changed.`;
    }
    if (this.operation === "use-disallowed-provider") {
      return disallowedProviderMessage(
        this.managedBy,
        this.providerLabel ?? this.providerInstanceId ?? "this",
      );
    }
    const provider =
      this.providerInstanceId === undefined ? "" : ` for provider ${this.providerInstanceId}`;
    const variable =
      this.environmentVariable === undefined
        ? ""
        : ` and environment variable ${this.environmentVariable}`;
    return `Server settings ${this.operation} failed${provider}${variable} at ${this.settingsPath}.`;
  }
}

export type UnifiedSettings = Omit<ServerSettings, keyof ModelPreferences> & ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

export const ServerSettingsPatch = Schema.Struct({
  rememberCodexMcpToolApproval: Schema.optionalKey(CodexMcpToolApproval),
  revokeCodexMcpToolApprovals: Schema.optionalKey(Schema.Array(CodexMcpToolApproval)),
  setModelFavorites: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...ModelFavorite.fields, favorite: Schema.Boolean })),
  ),
  setModelsHidden: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...ModelFavorite.fields, hidden: Schema.Boolean })),
  ),
  setProviderModelOrder: Schema.optionalKey(
    Schema.Struct({ provider: ProviderInstanceId, modelOrder: Schema.Array(TrimmedString) }),
  ),
  favorites: Schema.optionalKey(ModelFavorites),
  providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
  // Applied under the settings service's write lock, only while still unset.
  migrateModelPreferences: Schema.optionalKey(
    Schema.Struct({
      favorites: Schema.optionalKey(ModelFavorites),
      providerModelPreferences: Schema.optionalKey(ProviderModelPreferences),
    }),
  ),
  worktreeCleanup: Schema.optionalKey(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({ mode: Schema.Literal("off") }),
        Schema.Struct({
          mode: Schema.Literal("custom"),
          rules: Schema.Struct({
            worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
            worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
            worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
            worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
            worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
            worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
          }),
        }),
      ]),
    ),
  ),
  storageCleanup: Schema.optionalKey(
    Schema.Struct({
      worktreeKeepWhen: Schema.optionalKey(WorktreeKeepWhen),
      worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
      worktreeSettledAfterDays: Schema.optionalKey(SettledWorktreeRetentionDays),
      worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
      worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
      worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
      browserArtifactsAfterDays: Schema.optionalKey(StorageRetentionDays),
      logsAfterDays: Schema.optionalKey(StorageRetentionDays),
    }),
  ),
  worktreesDirectory: Schema.optionalKey(TrimmedString),
  fastWorktreeCheckout: Schema.optionalKey(Schema.Boolean),
  deleteOldToolCalls: Schema.optionalKey(Schema.Boolean),
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  problemReportsEnabled: Schema.optionalKey(Schema.Boolean),
  agentFeedback: Schema.optionalKey(Schema.Struct({ mode: AgentFeedbackMode })),
  telemetryTier: Schema.optionalKey(TelemetryTier),
  telemetryTierUpdatedAt: Schema.optionalKey(IsoDateTime),
  tandemTelemetrySnoozedUntil: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  autoUpdateProviders: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  keepAwakeWhileAgentsWork: Schema.optionalKey(Schema.Boolean),
  heavyRunQueueEnabled: Schema.optionalKey(Schema.Boolean),
  enableDesktopControl: Schema.optionalKey(Schema.Boolean),
  desktopControlCarefulVoice: Schema.optionalKey(Schema.Boolean),
  desktopControlRealtimeVoice: Schema.optionalKey(Schema.Boolean),
  tandemLiveSession: Schema.optionalKey(Schema.Boolean),
  desktopControlVoiceProvider: Schema.optionalKey(TandemVoiceProvider),
  tandemVoiceReplies: Schema.optionalKey(Schema.Boolean),
  tandemVoiceEngine: Schema.optionalKey(TandemReplyEngine),
  tandemVoiceKokoroVoice: Schema.optionalKey(Schema.String),
  tandemVoiceSpeed: Schema.optionalKey(TandemVoiceSpeed),
  desktopControlClickFinderViaTruSphere: Schema.optionalKey(Schema.Boolean),
  desktopControlClickFinderUrl: Schema.optionalKey(Schema.String),
  desktopControlClickFinderKey: Schema.optionalKey(SettingsSecretValue),
  desktopControlStreamFps: Schema.optionalKey(Schema.Literals([0, 1, 2])),
  tandemMemoryEnabled: Schema.optionalKey(Schema.Boolean),
  tandemTaskLedgerEnabled: Schema.optionalKey(Schema.Boolean),
  memoryMonitorMode: Schema.optionalKey(MemoryMonitorMode),
  tandemExtendedToolsEnabled: Schema.optionalKey(Schema.Boolean),
  tandemRoutinesEnabled: Schema.optionalKey(Schema.Boolean),
  tandemAnswerOnScreen: Schema.optionalKey(Schema.Boolean),
  tandemCursorStyle: Schema.optionalKey(TandemCursorStyle),
  tandemCursorColor: Schema.optionalKey(TandemCursorColor),
  tandemMemory: Schema.optionalKey(Schema.String),
  desktopControlActorModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  desktopControlPlannerModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  requireConnectDeviceApproval: Schema.optionalKey(Schema.Boolean),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enablePreviewTunnel: Schema.optionalKey(Schema.Boolean),
  cloudSpeechCredentials: Schema.optionalKey(
    Schema.Struct({
      openai: Schema.optionalKey(SettingsSecretValue),
      xai: Schema.optionalKey(SettingsSecretValue),
      openrouter: Schema.optionalKey(SettingsSecretValue),
      elevenlabs: Schema.optionalKey(SettingsSecretValue),
    }),
  ),
  speechModelId: Schema.optionalKey(Schema.String),
  speechAcceleration: Schema.optionalKey(SpeechAcceleration),
  speechModelUnloadTimeout: Schema.optionalKey(SpeechModelUnloadTimeout),
  speechProjectCustomWords: Schema.optionalKey(SpeechCustomWords),
  speechPostProcessingModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  projectAgentBrowserAccessOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  projectScriptOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))),
  ),
  projectAutoPullOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  fallbackModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** Replaces each project's override set; null removes it. Omitted providerInstances retains its stored value. */
  projectSettingsOverrides: Schema.optionalKey(
    Schema.Record(
      ProjectId,
      Schema.NullOr(
        keepUnknownOverrideKeys(
          Schema.Struct({
            ...ProjectSettingsOverrides.fields,
            sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSettings),
          }),
        ),
      ),
    ),
  ),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  enableDeviceSupport: Schema.optionalKey(Schema.Boolean),
  deviceOnboardingCompleted: Schema.optionalKey(Schema.Boolean),
  githubStarPromptDismissed: Schema.optionalKey(Schema.Boolean),
  deviceHosts: Schema.optionalKey(SshDeviceHostConfigs),
  easDeviceHosts: Schema.optionalKey(EasDeviceHostConfigs),
  simlockDeviceHosts: Schema.optionalKey(SimlockDeviceHostConfigs),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  compactIdleThreads: Schema.optionalKey(LegacyCompactIdleThreads),
  idleCompaction: Schema.optionalKey(IdleCompactionMode),
  sidebarAutoSettleKeepPullRequests: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  autoResumeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  providerFailoverEnabled: Schema.optionalKey(Schema.Boolean),
  providerFailoverModelSelections: Schema.optionalKey(ProviderFailoverModelSelections),
  snoozeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  snoozePresets: Schema.optionalKey(SnoozePresetSettings),
  hiddenThreadTags: Schema.optionalKey(Schema.Array(Schema.String)),
  hideTaggedThreads: Schema.optionalKey(Schema.Boolean),
  guestSharingEnabled: Schema.optionalKey(Schema.Boolean),
  threadGroupsEnabled: Schema.optionalKey(Schema.Boolean),
  workflowsEnabled: Schema.optionalKey(Schema.Boolean),
  studioEnabled: Schema.optionalKey(Schema.Boolean),
  designCatalogEnabled: Schema.optionalKey(Schema.Boolean),
  openUiEnabled: Schema.optionalKey(Schema.Boolean),
  teamRelayUrl: Schema.optionalKey(Schema.String),
  botsEnabled: Schema.optionalKey(Schema.Boolean),
  botsDefaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  botsProactiveGate: Schema.optionalKey(BotsProactiveGate),
  botsSlackTruSphereInbox: Schema.optionalKey(Schema.Boolean),
  kevUrl: Schema.optionalKey(Schema.String),
  kevModel: Schema.optionalKey(TrimmedNonEmptyString),
  kevEngageThreshold: Schema.optionalKey(KevEngageThreshold),
  kevApiKey: Schema.optionalKey(SettingsSecretValue),
  teamRelayGoogleClientId: Schema.optionalKey(Schema.String),
  teamRelayTruSphereUrl: Schema.optionalKey(Schema.String),
  teamRelayRemoteAccess: Schema.optionalKey(Schema.Boolean),
  sharedEnvironment: Schema.optionalKey(Schema.Boolean),
  sharedEnvironmentTailscaleAuth: Schema.optionalKey(Schema.Boolean),
  sharedEnvironmentAllowedEmails: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  sharedEnvironmentAllowInteractiveFactorySubscription: Schema.optionalKey(Schema.Boolean),
  sharedEnvironmentUserDrivers: Schema.optionalKey(Schema.Array(ProviderDriverKind)),
  messagingReadReceipts: Schema.optionalKey(Schema.Boolean),
  messagingLinkPreviews: Schema.optionalKey(Schema.Boolean),
  messagingDoNotDisturb: Schema.optionalKey(Schema.Boolean),
  messagingAway: Schema.optionalKey(Schema.Boolean),
  messagingDoNotDisturbFromStatus: Schema.optionalKey(
    Schema.NullOr(MessagingDoNotDisturbFromStatus),
  ),
  pingFeatures: Schema.optionalKey(PingFeaturesPatch),
  workflowSkippedRunsKept: Schema.optionalKey(WorkflowSkippedRunsKept),
  promptSuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
  backgroundCompactionEnabled: Schema.optionalKey(Schema.Boolean),
  eagerMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
  setMcpServerEager: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, eager: Schema.Boolean }),
  ),
  dismissedMcpSignIns: Schema.optionalKey(Schema.Array(Schema.String)),
  disabledAgentMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
  setAgentMcpServerOff: Schema.optionalKey(
    Schema.Struct({ name: Schema.String, off: Schema.Boolean }),
  ),
  backgroundActivity: Schema.optionalKey(
    Schema.Struct({
      schemaVersion: Schema.optionalKey(Schema.Literal(1)),
      profile: Schema.optionalKey(BackgroundActivityProfileSelection),
      baseProfile: Schema.optionalKey(BackgroundActivityProfile),
      overrides: Schema.optionalKey(BackgroundActivityOverrides),
    }),
  ),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  backgroundActivityProfile: Schema.optionalKey(BackgroundActivityProfile),
  defaultTheme: Schema.optionalKey(DefaultThemePreference),
  defaultThemeSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  defaultAppearance: Schema.optionalKey(DefaultAppearancePreference),
  defaultAppearanceSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  defaultSidebarRowLayout: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(Schema.String)),
  ),
  defaultSidebarRowLayoutSetAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  environmentIcon: Schema.optionalKey(Schema.NullOr(EnvironmentMachineKind)),
  environmentName: Schema.optionalKey(EnvironmentName),
  defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(ThreadEnvMode)),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: Schema.optionalKey(Schema.NullOr(WorktreeSubmodules)),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  ghqCloneLayout: Schema.optionalKey(Schema.Boolean),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  threadTitleInstructions: Schema.optionalKey(TrimmedString),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  removeAgentCreditsOnMerge: Schema.optionalKey(Schema.Boolean),
  sourceControlWritingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(SourceControlWritingStyleMode),
      customInstructions: Schema.optionalKey(TrimmedString),
      followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuidesEnabled: Schema.optionalKey(Schema.Boolean),
  reviewGuideModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  reviewGuideInstructions: Schema.optionalKey(TrimmedString),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
      otlpLogsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  /** Merges per host, replacing patched fields whole; redaction markers retain secrets, empty secrets remove them. A non-empty token map keeps the saved tokens of hosts it omits; an empty map clears them all. */
  sourceControlHosts: Schema.optionalKey(Schema.Record(Schema.String, SourceControlHostSettings)),
  offeredSourceControlProviders: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  // Replace whole maps to avoid half-merged driver configs.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  // Merge per source to avoid racing other edits; null removes an entry.
  usageLimitSources: Schema.optionalKey(
    Schema.Record(UsageLimitSourceId, Schema.NullOr(UsageLimitSourceConfig)),
  ),
  // Merge per entry like usageLimitSources; null removes an entry.
  textGenerators: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.NullOr(Schema.Union([TextGeneratorConfig, TextGeneratorUpdate])),
    ),
  ),
  secretProviders: Schema.optionalKey(
    Schema.Record(SecretProviderId, Schema.NullOr(SecretProviderConfigWrite)),
  ),

  usageHistoryRetentionDays: Schema.optionalKey(UsageHistoryRetentionDays),

  usagePriceOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(UsageModelPriceOverride)),
  ),

  usageModelAliases: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(TrimmedNonEmptyString)),
  ),
  /**
   * Each entry replaces one server; `null` removes it. A sensitive variable
   * sent back with `valueRedacted` and no value keeps its stored secret.
   */
  mcpServers: Schema.optionalKey(Schema.Record(McpServerName, Schema.NullOr(McpServerConfig))),
  /** Remove just this server under the settings write lock, preserving concurrent project edits. */
  removeProjectMcpServer: Schema.optionalKey(
    Schema.Struct({ projectId: ProjectId, name: McpServerName }),
  ),
  /** Save just this server, as above. */
  setProjectMcpServer: Schema.optionalKey(
    Schema.Struct({ projectId: ProjectId, name: McpServerName, server: McpServerProjectOverride }),
  ),
  disabledSkills: Schema.optionalKey(DisabledSkills),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

/**
 * Clients choose approvals through the request that offered them. Theme tools validate their
 * defaults. Only server.setTelemetryTier checks locks and clears the queue, and only
 * server.snoozeTandemTelemetry decides when a snooze ends.
 */
export const ClientServerSettingsPatch = ServerSettingsPatch.mapFields(
  Struct.omit([
    "rememberCodexMcpToolApproval",
    "telemetryTier",
    "telemetryTierUpdatedAt",
    "tandemTelemetrySnoozedUntil",
    "defaultTheme",
    "defaultThemeSetAt",
    "defaultAppearance",
    "defaultAppearanceSetAt",
    "defaultSidebarRowLayout",
    "defaultSidebarRowLayoutSetAt",
  ]),
);

/** The host runs saved project scripts, some without anyone asking: on worktree creation and on settle. */
function carriesProjectScripts(patch: ServerSettingsPatch): boolean {
  return (
    patch.defaultProjectScripts !== undefined ||
    Object.values(patch.projectScriptOverrides ?? {}).some((scripts) => scripts !== null) ||
    Object.values(patch.projectSettingsOverrides ?? {}).some(
      (overrides) => overrides?.defaultProjectScripts !== undefined,
    )
  );
}

export function requiredScopesForServerSettingsPatch(
  patch: ServerSettingsPatch,
): ReadonlyArray<AuthEnvironmentScope> {
  let changesProviders =
    patch.removeProjectMcpServer !== undefined || patch.setProjectMcpServer !== undefined;
  let changesSettings = false;
  let changesAccess = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (
      key === "requireConnectDeviceApproval" ||
      key === "enablePreviewTunnel" ||
      // The relay says whose phones may connect, and TruSphere says who this server's person is.
      key === "teamRelayUrl" ||
      key === "teamRelayTruSphereUrl" ||
      key === "teamRelayRemoteAccess" ||
      key === "sharedEnvironment" ||
      key === "sharedEnvironmentTailscaleAuth" ||
      key === "sharedEnvironmentAllowedEmails" ||
      key === "sharedEnvironmentAllowInteractiveFactorySubscription" ||
      key === "sharedEnvironmentUserDrivers"
    ) {
      changesAccess = true;
    } else if (
      key === "providers" ||
      key === "providerInstances" ||
      key === "usageLimitSources" ||
      key === "textGenerators" ||
      key === "secretProviders" ||
      key === "autoUpdateProviders" ||
      // A server is a command T3 runs for every agent, like a provider binary.
      key === "mcpServers"
    ) {
      changesProviders = true;
    } else {
      changesSettings = true;
    }
  }
  // A reference can name any secret the store holds; choosing where one goes is provider authority.
  if (containsSecretReference(patch)) changesProviders = true;
  // Removing a secret provider also clears the settings fields that read from it.
  if (Object.values(patch.secretProviders ?? {}).some((entry) => entry === null)) {
    changesSettings = true;
  }
  // A project's own server is a command too. Switching an inherited one on or off is a setting.
  if (
    Object.values(patch.projectSettingsOverrides ?? {}).some((entry) =>
      Object.values(entry?.mcpServers ?? {}).some((server) => server.transport !== undefined),
    )
  ) {
    changesProviders = true;
  }
  return [
    ...(changesSettings || (!changesProviders && !changesAccess) ? [AuthSettingsWriteScope] : []),
    ...(changesProviders ? [AuthProvidersManageScope] : []),
    ...(changesAccess ? [AuthAccessWriteScope] : []),
    // Saving a script is choosing a command for the host to run, wherever the patch carries it.
    ...(carriesProjectScripts(patch) ? [AuthOrchestrationOperateScope] : []),
  ];
}

/** Host-executed project scripts require settings-write authority in addition to orchestration:operate. */
export function requiredScopesForProjectMutation(
  mutation: ProjectMutation,
): ReadonlyArray<AuthEnvironmentScope> {
  if (mutation.type === "project.delete" || mutation.scripts === undefined) {
    return [AuthOrchestrationOperateScope];
  }
  return [
    ...new Set([
      AuthOrchestrationOperateScope,
      ...requiredScopesForServerSettingsPatch({ defaultProjectScripts: mutation.scripts }),
    ]),
  ];
}
