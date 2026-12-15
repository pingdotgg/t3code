import {
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
  DesktopUpdateChannelSchema,
  type DesktopQuietRelaunchStatus,
  type DesktopRuntimeInfo,
  type DesktopUpdateActionResult,
  type DesktopUpdateAutomationMode,
  type DesktopUpdateChannel,
  type DesktopUpdateCheckResult,
  type DesktopUpdateState,
} from "@t3tools/contracts";
import { errorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import { removeQuietRelaunchMarker, writeQuietRelaunchMarker } from "./quietRelaunchMarker.ts";
import {
  normalizeDesktopUpdateReleaseNotes,
  releaseNotesOfOfferedVersion,
} from "./releaseNotes.ts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadLost,
  reduceDesktopUpdateStateOnDownloadProgress,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
  resolveNotAppliedInstallVersion,
} from "./updateMachine.ts";

const CHANNEL_CHANGE_RETRY_DELAY = Duration.seconds(1);
const CHANNEL_CHANGE_RETRIES = 30;
const AUTO_UPDATE_STARTUP_DELAY = "15 seconds";
const AUTO_UPDATE_POLL_INTERVAL = "1 hour";
const AUTO_UPDATE_RETRY_DELAY = "2 minutes";
const UPDATE_CHECK_WAIT = Duration.seconds(90);
// The Windows installer can take over a minute to replace the app (Defender scans the payload), and
// an old-version launch in that window is not a failed install.
const INSTALL_APPLY_GRACE_MS = 5 * 60_000;

type UpdateAction = "check" | "download" | "install" | "install-recovery" | "channel";

interface DesktopPreparedUpdateInstallResult extends DesktopUpdateActionResult {
  readonly failed: boolean;
}

const AppUpdateYmlConfig = Schema.Record(Schema.String, Schema.String);
type AppUpdateYmlConfig = typeof AppUpdateYmlConfig.Type;

const UpdateInfo = Schema.Struct({
  version: Schema.String,
  // Malformed notes must not block update-state decoding; normalizeDesktopUpdateReleaseNotes validates separately.
  releaseNotes: Schema.optional(Schema.Unknown),
  releaseName: Schema.optional(Schema.NullOr(Schema.String)),
  releaseDate: Schema.optional(Schema.String),
  downloadedFile: Schema.optional(Schema.String),
});

const DownloadProgressInfo = Schema.Struct({
  percent: Schema.Number,
});
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = "desktop-update-install.json";
const DesktopUpdateInstallRecord = Schema.fromJsonString(
  Schema.Struct({
    fromVersion: Schema.String,
    targetVersion: Schema.String,
    startedAt: Schema.optional(Schema.Number),
  }),
);
const decodeInstallRecord = Schema.decodeUnknownEffect(DesktopUpdateInstallRecord);
const encodeInstallRecord = Schema.encodeEffect(DesktopUpdateInstallRecord);

const decodeAppUpdateYmlConfig = Schema.decodeUnknownEffect(AppUpdateYmlConfig);
const decodeUpdateInfo = Schema.decodeUnknownEffect(UpdateInfo);
const decodeDownloadProgressInfo = Schema.decodeUnknownEffect(DownloadProgressInfo);

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export class DesktopUpdateActionInProgressError extends Schema.TaggedError<DesktopUpdateActionInProgressError>()(
  "DesktopUpdateActionInProgressError",
  {
    action: Schema.Literals(["check", "download", "install", "channel"]),
    requestedChannel: DesktopUpdateChannelSchema,
  },
) {
  override get message(): string {
    return `Cannot change the desktop update channel to ${this.requestedChannel} while an update ${this.action} action is in progress.`;
  }
}

export class DesktopUpdateChannelPersistenceError extends Schema.TaggedError<DesktopUpdateChannelPersistenceError>()(
  "DesktopUpdateChannelPersistenceError",
  {
    channel: DesktopUpdateChannelSchema,
    cause: Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError),
  },
) {
  override get message(): string {
    return `Failed to persist the ${this.channel} desktop update channel.`;
  }
}

export class DesktopUpdatePollerError extends Schema.TaggedError<DesktopUpdatePollerError>()(
  "DesktopUpdatePollerError",
  {
    poller: Schema.Literals(["startup", "poll", "resume"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.poller} poller failed.`;
  }
}

export class DesktopUpdateEventHandlingError extends Schema.TaggedError<DesktopUpdateEventHandlingError>()(
  "DesktopUpdateEventHandlingError",
  {
    event: Schema.Literals(["update-available", "download-progress", "update-downloaded"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to handle desktop update ${this.event} event.`;
  }
}

export class DesktopUpdaterReportedError extends Schema.TaggedError<DesktopUpdaterReportedError>()(
  "DesktopUpdaterReportedError",
  {
    operation: Schema.Literals(["check", "download", "install", "channel", "background"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop updater ${this.operation} operation reported an error.`;
  }
}

export class DesktopUpdateUnexpectedActionError extends Schema.TaggedError<DesktopUpdateUnexpectedActionError>()(
  "DesktopUpdateUnexpectedActionError",
  {
    action: Schema.Literals(["download", "install"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop update ${this.action} action failed unexpectedly.`;
  }
}

export class DesktopUpdateChannelManagedError extends Schema.TaggedError<DesktopUpdateChannelManagedError>()(
  "DesktopUpdateChannelManagedError",
  {
    channel: DesktopUpdateChannelSchema,
    policyMessage: Schema.String,
  },
) {
  override get message(): string {
    return `${this.policyMessage} The ${this.channel} channel is not available.`;
  }
}

export const DesktopUpdateSetChannelError = Schema.Union([
  DesktopUpdateActionInProgressError,
  DesktopUpdateChannelPersistenceError,
  DesktopUpdateChannelManagedError,
]);
export type DesktopUpdateSetChannelError = typeof DesktopUpdateSetChannelError.Type;

export class DesktopUpdates extends Context.Service<
  DesktopUpdates,
  {
    readonly getState: Effect.Effect<DesktopUpdateState>;
    readonly isActionActive: Effect.Effect<boolean>;
    readonly isInstallActive: Effect.Effect<boolean>;
    readonly subscribe: Effect.Effect<
      {
        readonly latest: DesktopUpdateState;
        readonly changes: Stream.Stream<DesktopUpdateState>;
      },
      never,
      Scope.Scope
    >;
    readonly emitState: Effect.Effect<void>;
    readonly disabledReason: Effect.Effect<Option.Option<string>>;
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
    readonly setChannel: (
      channel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) => Effect.Effect<DesktopUpdateState, DesktopUpdateSetChannelError>;
    readonly setAutomationMode: (
      mode: DesktopUpdateAutomationMode,
    ) => Effect.Effect<DesktopUpdateState, DesktopAppSettings.DesktopSettingsWriteError>;
    /** The saved automation mode, lowered to "notify" where this install cannot update quietly. */
    readonly getAutomationMode: Effect.Effect<DesktopUpdateAutomationMode>;
    readonly armQuietRelaunch: Effect.Effect<DesktopUpdateState>;
    readonly cancelQuietRelaunch: Effect.Effect<DesktopUpdateState>;
    readonly isQuietRelaunchArmed: Effect.Effect<boolean>;
    /** The downloaded version a quiet install may try; null after its quiet install failed. */
    readonly quietInstallVersion: Effect.Effect<string | null>;
    readonly setQuietRelaunchStatus: (
      status: Omit<DesktopQuietRelaunchStatus, "supported">,
    ) => Effect.Effect<void>;
    /** `allowDowngrade` is for a guarded track switch, which checked that older release. */
    readonly check: (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) => Effect.Effect<DesktopUpdateCheckResult>;
    readonly download: Effect.Effect<DesktopUpdateActionResult>;
    readonly install: Effect.Effect<DesktopUpdateActionResult>;
    readonly installPrepared: (
      expectedVersion: string,
    ) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
    readonly installQuiet: (options: {
      readonly expectedVersion?: string;
      /** Rechecked before the install writes its markers; false defers the quiet install. */
      readonly isStillOccluded: Effect.Effect<boolean>;
    }) => Effect.Effect<DesktopPreparedUpdateInstallResult>;
  }
>()("@t3tools/desktop/updates/DesktopUpdates") {}

const {
  logInfo: logUpdaterInfo,
  logWarning: logUpdaterWarning,
  logError: logUpdaterError,
} = DesktopObservability.makeComponentLogger("desktop-updater");

function redactMessage(message: string): string {
  return (message.split(/[\r\n]/, 1)[0] ?? "")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted credential]")
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi,
      "[redacted header]",
    )
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[redacted credential]",
    )
    .slice(0, 512)
    .replace(/\p{Surrogate}$/u, "");
}

function summarizeCause(cause: unknown, depth: number): string {
  if (depth >= 3) return "[truncated cause]";
  if (Cause.isCause(cause)) {
    return cause.reasons
      .slice(0, 3)
      .map((reason) =>
        reason._tag === "Fail"
          ? summarizeCause(reason.error, depth + 1)
          : reason._tag === "Die"
            ? summarizeCause(reason.defect, depth + 1)
            : "Interrupted",
      )
      .join("; ");
  }
  if (typeof cause === "string") return redactMessage(cause);
  if (typeof cause !== "object" || cause === null) return errorTag(cause);

  const error = cause as {
    readonly message?: unknown;
    readonly code?: unknown;
    readonly cause?: unknown;
  };
  const code =
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
      ? ` [${error.code}]`
      : "";
  const message = typeof error.message === "string" ? `: ${redactMessage(error.message)}` : "";
  const nested =
    error.cause === undefined ? "" : `; caused by ${summarizeCause(error.cause, depth + 1)}`;
  return `${errorTag(cause)}${code}${message}${nested}`;
}

export function describeUpdateErrorCause(cause: unknown): string {
  try {
    return summarizeCause(cause, 0)
      .slice(0, 1024)
      .replace(/\p{Surrogate}$/u, "");
  } catch {
    return "UnknownError";
  }
}

function parseAppUpdateYml(raw: string): Effect.Effect<Option.Option<AppUpdateYmlConfig>> {
  const entries: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const match = line.match(/^(\w+):\s*(.+)$/);
    if (match?.[1] && match[2]) {
      entries[match[1]] = match[2].trim();
    }
  }

  return decodeAppUpdateYmlConfig(entries).pipe(
    Effect.map((config) => (config.provider ? Option.some(config) : Option.none())),
    Effect.orElseSucceed(() => Option.none<AppUpdateYmlConfig>()),
  );
}

function createBaseUpdateState(
  channel: DesktopUpdateChannel,
  disabledReason: Option.Option<string>,
  manualInstall: boolean,
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
): DesktopUpdateState {
  const canCheck = Option.isNone(disabledReason);
  return {
    ...createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo, channel),
    enabled: canCheck && !manualInstall,
    status: canCheck ? "idle" : "disabled",
    message: Option.getOrNull(disabledReason),
  };
}

function getCanRetryFromState(state: DesktopUpdateState): boolean {
  return state.availableVersion !== null || state.downloadedVersion !== null;
}

function isOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "manual" || state.status === "downloaded";
}

function shouldBroadcastDownloadProgress(
  currentState: DesktopUpdateState,
  nextPercent: number,
): boolean {
  if (currentState.status !== "downloading") {
    return true;
  }

  const currentPercent = currentState.downloadPercent;
  if (currentPercent === null) {
    return true;
  }

  const previousStep = Math.floor(currentPercent / 10);
  const nextStep = Math.floor(nextPercent / 10);
  return nextStep !== previousStep || nextPercent === 100;
}

function getAutoUpdateDisabledReason(args: {
  policy: DesktopUpdatePolicy.UpdatePolicy;
  isDevelopment: boolean;
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImage?: string | undefined;
  isDebPackage: boolean;
  manualInstall: boolean;
  disabledByEnv: boolean;
  hasUpdateFeedConfig: boolean;
}): string | null {
  if (args.policy.mode === "off") {
    return args.policy.message ?? "Updates are turned off on this machine.";
  }
  if (!args.hasUpdateFeedConfig) {
    return "Automatic updates are not available because no update feed is configured.";
  }
  if (args.isDevelopment || !args.isPackaged) {
    return "Automatic updates are only available in packaged production builds.";
  }
  if (args.disabledByEnv) {
    return "Automatic updates are disabled by the T3CODE_DISABLE_AUTO_UPDATE setting.";
  }
  if (args.manualInstall) return null;
  if (args.platform === "linux" && !args.appImage && !args.isDebPackage) {
    return m(
      msg(
        "If you extracted an AppImage, point your shortcut to the original AppImage or install the .deb on Ubuntu or Debian. If you used a package manager, update through it.",
      ),
    );
  }
  return null;
}

const trackLabel = (channel: DesktopUpdateChannel) =>
  channel === "nightly" ? "Nightly" : "Stable";

// Clients localize `trackMismatch`; this English text serves older renderers and remote reports.
const trackMismatchMessage = (build: DesktopUpdateChannel, saved: DesktopUpdateChannel) =>
  `This ${trackLabel(build)} build can't update from the ${trackLabel(saved)} track on its own. Switch the update track back to ${trackLabel(build)}, or use Review beside Update track to retry the switch to ${trackLabel(saved)}.`;

function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
  return runtimeInfo.hostArch === "arm64" && runtimeInfo.appArch === "x64";
}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
  const markerServices = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | DesktopEnvironment.DesktopEnvironment
  >();
  // Any user can set the mock flag, so it never replaces an administrator's update source.
  const mockUpdates = config.mockUpdates && policy.message === null;

  const activeUpdateActionRef = yield* Ref.make<Option.Option<UpdateAction>>(Option.none());
  // The downloaded version a one-time "Relaunch when idle" was requested for; a later download
  // does not inherit it.
  const manualQuietRelaunchVersionRef = yield* Ref.make(Option.none<string>());
  // A failed install already stopped and restarted the server, so its version is not retried
  // quietly until the user asks again or another version downloads.
  const quietInstallFailedVersionRef = yield* Ref.make(Option.none<string>());
  const installRunningBackendsRef = yield* Ref.make<
    ReadonlyArray<DesktopBackendPool.DesktopBackendInstance>
  >([]);
  const finishedUpdateActions = yield* PubSub.unbounded<UpdateAction>();
  const updaterConfiguredRef = yield* Ref.make(false);
  const lastCheckFailedRef = yield* Ref.make(false);
  const lastLoggedDownloadMilestoneRef = yield* Ref.make(-1);
  const notAppliedVersionRef = yield* Ref.make(Option.none<string>());
  let previousInstallTarget: string | undefined;
  const downloadedFileRef = yield* Ref.make(Option.none<string>());
  // The release a track switch's database check cleared. A build crosses to another track only
  // through such a switch, and never below that release: version order alone cannot tell whether
  // a Stable knows a Nightly's migrations.
  const releaseFloorRef = yield* Ref.make(Option.none<string>());
  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(
      environment.appVersion,
      environment.runtimeInfo,
      environment.defaultDesktopSettings.updateChannel,
    ),
  );

  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  // Serialize writes and publishes against subscription so snapshots cannot overlap the first change.
  const stateMutex = yield* Semaphore.make(1);

  const emitState = Ref.get(updateStateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Effect.gen(function* () {
          const quietRelaunch = yield* Ref.get(quietRelaunchStatusRef);
          const nextState: DesktopUpdateState = {
            ...state,
            quietRelaunch: state.quietRelaunch ?? quietRelaunch,
          };
          yield* Ref.set(updateStateRef, nextState);
          yield* PubSub.publish(stateChanges, nextState);
        }),
      )
      .pipe(Effect.andThen(emitState));

  const isManualQuietRelaunchArmed = Effect.all([
    Ref.get(manualQuietRelaunchVersionRef),
    Ref.get(updateStateRef),
  ]).pipe(
    Effect.map(
      ([version, state]) =>
        quietInstallSupported &&
        Option.isSome(version) &&
        version.value === state.downloadedVersion,
    ),
  );

  const updateState = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => {
        const nextState = f(state);
        return setState(nextState).pipe(Effect.as(nextState));
      }),
    );

  const appUpdateYmlConfig = yield* fileSystem
    .readFileString(environment.appUpdateYmlPath, "utf-8")
    .pipe(
      Effect.option,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(Option.none<AppUpdateYmlConfig>()),
          onSome: parseAppUpdateYml,
        }),
      ),
    );

  // electron-updater uses this marker to install .deb updates with dpkg.
  const isDebPackage =
    environment.platform === "linux" && environment.isPackaged
      ? yield* fileSystem
          .readFileString(environment.path.join(environment.resourcesPath, "package-type"))
          .pipe(
            Effect.map((packageType) => packageType.trim() === "deb"),
            Effect.orElseSucceed(() => false),
          )
      : false;

  const officialFeed = Option.exists(
    appUpdateYmlConfig,
    (feed) => feed.provider === "github" && feed.owner === "pingdotgg" && feed.repo === "t3code",
  );
  // AUR also unpacks AppImages. Leave system-owned copies to their package manager.
  const userId = yield* HostProcess.UserId;
  const manualInstall =
    (mockUpdates || officialFeed) &&
    environment.platform === "linux" &&
    environment.isPackaged &&
    !isDebPackage &&
    Option.isNone(config.appImagePath) &&
    policy.message === null &&
    policy.feedUrl === undefined &&
    userId !== undefined &&
    userId !== 0 &&
    (yield* fileSystem.stat(environment.path.join(environment.resourcesPath, "..", "AppRun")).pipe(
      Effect.map((info) => info.type === "File" && Option.contains(info.uid, userId)),
      Effect.orElseSucceed(() => false),
    ));

  // A .deb install asks for a password, which nobody answers while the app is hidden or locked.
  // An extracted AppImage cannot download or install on its own.
  const quietInstallSupported = !isDebPackage && !manualInstall;
  const effectiveAutomationMode = (mode: DesktopUpdateAutomationMode) =>
    quietInstallSupported ? mode : "notify";
  const getAutomationMode = desktopSettings.get.pipe(
    Effect.map((settings) => effectiveAutomationMode(settings.updateAutomation)),
  );
  const quietRelaunchStatusRef = yield* Ref.make<DesktopQuietRelaunchStatus>({
    automation: effectiveAutomationMode(environment.defaultDesktopSettings.updateAutomation),
    armed: false,
    manual: false,
    supported: quietInstallSupported,
    blockers: [],
  });

  // Reads the saved setting, not quietRelaunchStatusRef: the observer rewrites that copy and it
  // holds defaults until configure runs.
  const quietInstallVersion = Effect.all([
    Ref.get(updateStateRef),
    Ref.get(quietInstallFailedVersionRef),
  ]).pipe(
    Effect.map(([state, failed]) =>
      state.status === "downloaded" && !Option.contains(failed, state.downloadedVersion)
        ? state.downloadedVersion
        : null,
    ),
  );
  const isQuietInstallWanted = Effect.all([
    getAutomationMode,
    isManualQuietRelaunchArmed,
    quietInstallVersion,
  ]).pipe(
    Effect.map(
      ([automation, manual, version]) =>
        version !== null && (automation === "install-when-idle" || manual),
    ),
  );

  const refreshQuietRelaunchStatus = Effect.fn("desktop.updates.refreshQuietRelaunchStatus")(
    function* (automation?: DesktopUpdateAutomationMode) {
      const currentStatus = yield* Ref.get(quietRelaunchStatusRef);
      const nextAutomation =
        automation === undefined ? currentStatus.automation : effectiveAutomationMode(automation);
      const manual = yield* isManualQuietRelaunchArmed;
      const version = yield* quietInstallVersion;
      const nextStatus: DesktopQuietRelaunchStatus = {
        ...currentStatus,
        automation: nextAutomation,
        manual,
        armed: version !== null && (nextAutomation === "install-when-idle" || manual),
      };
      yield* Ref.set(quietRelaunchStatusRef, nextStatus);
      return yield* updateState((current) => ({ ...current, quietRelaunch: nextStatus }));
    },
  );

  const resolveDisabledReason = Effect.sync(() => {
    return Option.fromNullishOr(
      getAutoUpdateDisabledReason({
        policy,
        isDevelopment: environment.isDevelopment,
        isPackaged: environment.isPackaged,
        platform: environment.platform,
        appImage: Option.getOrUndefined(config.appImagePath),
        isDebPackage,
        manualInstall,
        disabledByEnv: config.disableAutoUpdate,
        hasUpdateFeedConfig:
          Option.isSome(appUpdateYmlConfig) || mockUpdates || policy.feedUrl !== undefined,
      }),
    );
  });

  // Without nightly, an install on that channel stays put until its user picks stable: moving it
  // silently would be a downgrade nobody asked for, and checking nightly would break the policy.
  const channelBlockedReason = (channel: DesktopUpdateChannel): Option.Option<string> =>
    channel === "nightly" && !policy.allowNightly
      ? Option.some(
          `${policy.message ?? "Nightly updates are turned off on this machine."} Switch to the stable channel to keep getting updates.`,
        )
      : Option.none();

  const offerable = (version: string, state: DesktopUpdateState) =>
    Ref.get(releaseFloorRef).pipe(
      Effect.map((floor) => {
        if (desktopUpdateChannelOf(version) !== state.channel) return false;
        if (Option.isSome(floor) && compareSemverVersions(version, floor.value) < 0) return false;
        // Manual checks follow the saved track without a reinstall or a downgrade.
        if (manualInstall) return compareSemverVersions(version, environment.appVersion) > 0;
        return (
          Option.isSome(floor) || desktopUpdateChannelOf(environment.appVersion) === state.channel
        );
      }),
    );

  // An automatic install on another track needs a release floor from a guarded switch.
  // A track the policy blocks is never named as the one to switch to.
  const noOfferState = (state: DesktopUpdateState, checkedAt: string) =>
    Effect.map(Ref.get(releaseFloorRef), (floor) => {
      const buildChannel = desktopUpdateChannelOf(environment.appVersion);
      if (manualInstall || Option.isSome(floor) || buildChannel === state.channel) {
        return reduceDesktopUpdateStateOnNoUpdate(state, checkedAt);
      }
      const blocked = channelBlockedReason(buildChannel);
      if (Option.isSome(blocked)) {
        return reduceDesktopUpdateStateOnCheckFailure(state, blocked.value, checkedAt);
      }
      return reduceDesktopUpdateStateOnCheckFailure(
        state,
        trackMismatchMessage(buildChannel, state.channel),
        checkedAt,
        { buildChannel },
      );
    });

  const resolveStateDisabledReason = (channel: DesktopUpdateChannel) =>
    resolveDisabledReason.pipe(Effect.map(Option.orElse(() => channelBlockedReason(channel))));

  const activeUpdateAction = Ref.get(activeUpdateActionRef);

  const tryStartUpdateAction = (action: UpdateAction): Effect.Effect<boolean> =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) ? [false, activeAction] : [true, Option.some(action)],
    );

  const tryStartChannelChange = Ref.modify(activeUpdateActionRef, (activeAction) =>
    Option.isSome(activeAction)
      ? [activeAction, activeAction]
      : [Option.none<UpdateAction>(), Option.some<UpdateAction>("channel")],
  );

  const finishUpdateAction = (action: UpdateAction): Effect.Effect<void> =>
    Ref.modify(activeUpdateActionRef, (activeAction) => {
      const finished = Option.isSome(activeAction) && activeAction.value === action;
      return [finished, finished ? Option.none() : activeAction] as const;
    }).pipe(
      Effect.flatMap((finished) =>
        finished ? PubSub.publish(finishedUpdateActions, action).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  // Re-runs admit after each finished action, so a caller waiting on a check decides on its result.
  const admitAfterCheck = Effect.fn("desktop.updates.admitAfterCheck")(function* (
    admit: Effect.Effect<"admitted" | "refused" | "wait-for-check">,
  ) {
    const actionCompletions = yield* PubSub.subscribe(finishedUpdateActions);
    let admission = yield* stateMutex.withPermits(1)(admit);
    while (admission === "wait-for-check") {
      const finishedAction = yield* PubSub.take(actionCompletions).pipe(
        Effect.timeoutOption(UPDATE_CHECK_WAIT),
      );
      admission = Option.isNone(finishedAction)
        ? "refused"
        : yield* stateMutex.withPermits(1)(admit);
    }
    return admission;
  });

  const applyAutoUpdaterChannel = Effect.fn("desktop.updates.applyAutoUpdaterChannel")(function* (
    channel: DesktopUpdateChannel,
  ) {
    yield* Effect.annotateCurrentSpan({ channel });
    const allowsPrerelease = channel === "nightly";
    yield* electronUpdater.setChannel(channel);
    yield* electronUpdater.setAllowPrerelease(allowsPrerelease);
    // An older build can lack migrations this one ran. Only a guarded track switch's own check
    // may offer one.
    yield* electronUpdater.setAllowDowngrade(false);
    yield* electronUpdater.setFullChangelog(allowsPrerelease);
    yield* logUpdaterInfo("using update channel", {
      channel,
      allowPrerelease: allowsPrerelease,
      fullChangelog: allowsPrerelease,
    });
  });

  // The flag is shared updater state, so callers flip it only while holding a reservation.
  const runUpdaterCheck = Effect.fn("desktop.updates.runUpdaterCheck")(function* (
    allowDowngrade: boolean,
  ) {
    const restoreDowngrade = yield* electronUpdater.allowDowngrade;
    if (allowDowngrade && !manualInstall) yield* electronUpdater.setAllowDowngrade(true);
    return yield* electronUpdater
      .checkForUpdates(manualInstall)
      .pipe(
        Effect.ensuring(electronUpdater.setAllowDowngrade(restoreDowngrade).pipe(Effect.ignore)),
      );
  });

  const checkForUpdates = Effect.fn("desktop.updates.checkForUpdates")(function* (
    reason: string,
    actionReservation: "acquire" | "held" = "acquire",
    allowDowngrade = false,
  ) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;

    const state = yield* Ref.get(updateStateRef);
    // A configured updater is disabled only by a channel the managed policy blocks.
    if (state.status === "disabled") return false;
    if (state.status === "downloading") {
      yield* logUpdaterInfo("skipping update check while update is active", {
        reason,
        status: state.status,
      });
      return false;
    }

    if (actionReservation === "acquire" && !(yield* tryStartUpdateAction("check"))) {
      yield* logUpdaterInfo("skipping update check while another update action runs", { reason });
      return false;
    }

    const check = Effect.gen(function* () {
      // An offer stays on screen while re-checking, so finding it again changes nothing.
      if (!isOffered(state)) {
        yield* setState(reduceDesktopUpdateStateOnCheckStart(state, yield* currentIsoTimestamp));
      }
      yield* logUpdaterInfo("checking for updates", { reason });

      return yield* runUpdaterCheck(allowDowngrade).pipe(
        Effect.andThen(Ref.set(lastCheckFailedRef, false)),
        Effect.as(true),
        Effect.catchTags({
          ElectronUpdaterCheckForUpdatesError: Effect.fn(
            "desktop.updates.handleCheckForUpdatesFailure",
          )(function* (error) {
            yield* Ref.set(lastCheckFailedRef, true);
            const failedAt = yield* currentIsoTimestamp;
            yield* updateState((current) =>
              // A failed check does not withdraw the offer an earlier check found.
              current.status === "available" || current.status === "manual"
                ? { ...current, checkedAt: failedAt }
                : reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause: describeUpdateErrorCause(error.cause),
              channel: error.channel,
            });
            return true;
          }),
        }),
      );
    });

    return yield* actionReservation === "held"
      ? check
      : check.pipe(
          Effect.onInterrupt(() => setState(state)),
          Effect.ensuring(finishUpdateAction("check")),
        );
  });

  const failDownload = Effect.fn("desktop.updates.failDownload")(function* (message: string) {
    yield* updateState((current) => reduceDesktopUpdateStateOnDownloadFailure(current, message));
    yield* logUpdaterWarning(message);
  });

  // A poll already checked the feed. Only explicit downloads and missing-file recovery refresh it.
  const downloadAvailableUpdate = Effect.fn("desktop.updates.downloadAvailableUpdate")(function* (
    refresh: boolean,
    minimumVersion?: string,
  ) {
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          const state = yield* Ref.get(updateStateRef);
          if (
            !state.enabled ||
            !(yield* Ref.get(updaterConfiguredRef)) ||
            state.status !== "available"
          ) {
            return "refused" as const;
          }
          const activeAction = yield* Ref.get(activeUpdateActionRef);
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          return (yield* tryStartUpdateAction("download"))
            ? ("admitted" as const)
            : ("refused" as const);
        }),
      ),
    );
    if (admission === "refused") {
      return { accepted: false, completed: false };
    }

    const offered = yield* Ref.get(updateStateRef);
    let state = offered;
    return yield* Effect.gen(function* () {
      if (refresh) {
        // electron-updater downloads what its last check found, which can be hours old.
        yield* logUpdaterInfo("checking for updates", { reason: "download" });
        const checked = yield* runUpdaterCheck(
          offered.channel !== desktopUpdateChannelOf(environment.appVersion),
        ).pipe(
          Effect.as(true),
          // A failed check keeps electron-updater's earlier result, so the known offer still downloads.
          Effect.catchTags({
            ElectronUpdaterCheckForUpdatesError: (error) =>
              logUpdaterWarning(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
              }).pipe(Effect.as(false)),
          }),
        );
        // That earlier result can be older than the version a recovery must restore.
        if (!checked && minimumVersion !== undefined) {
          yield* failDownload(`Could not check for ${minimumVersion} again.`);
          return { accepted: true, completed: false };
        }
      }
      state = yield* Ref.get(updateStateRef);
      if (
        minimumVersion !== undefined &&
        (state.status !== "available" ||
          state.availableVersion === null ||
          compareSemverVersions(state.availableVersion, minimumVersion) < 0)
      ) {
        yield* failDownload(`The update feed no longer offers ${minimumVersion}.`);
        return { accepted: true, completed: false };
      }
      if (state.status !== "available") {
        return { accepted: true, completed: false };
      }
      yield* setState(reduceDesktopUpdateStateOnDownloadStart(state));
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );
      yield* logUpdaterInfo("downloading update");
      yield* electronUpdater.downloadUpdate;
      return { accepted: true, completed: true };
    }).pipe(
      Effect.catchTags({
        ElectronUpdaterDownloadUpdateError: Effect.fn("desktop.updates.handleDownloadFailure")(
          function* (error) {
            const cause = describeUpdateErrorCause(error.cause);
            yield* updateState((current) =>
              reduceDesktopUpdateStateOnDownloadFailure(current, `${error.message} ${cause}`),
            );
            yield* logUpdaterError(error.message, {
              errorTag: error._tag,
              cause,
              channel: error.channel,
            });
            return { accepted: true, completed: false };
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateState((current) => (current.status === "downloading" ? state : current)).pipe(
          Effect.asVoid,
        ),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        const error = new DesktopUpdateUnexpectedActionError({ action: "download", cause });
        return Effect.gen(function* () {
          yield* updateState((current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: describeUpdateErrorCause(error.cause),
            action: error.action,
          });
          return { accepted: true, completed: false };
        });
      }),
      Effect.ensuring(finishUpdateAction("download")),
    );
  });

  const updateRestartMarkerDir = environment.path.join(environment.baseDir, "runtime");
  const updateRestartMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_RESTART_MARKER_FILE,
  );
  const writeUpdateRestartMarker = fileSystem
    .makeDirectory(updateRestartMarkerDir, { recursive: true })
    .pipe(
      Effect.andThen(fileSystem.writeFileString(updateRestartMarkerPath, "")),
      Effect.catch((error) =>
        logUpdaterWarning("Could not write the update restart marker.", { errorTag: error._tag }),
      ),
    );

  const updateInProgressMarkerPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  );
  const encodeUpdateMarker = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ startedAt: Schema.Number, expiresAt: Schema.Number })),
  );
  const updateInProgressTempPath = `${updateInProgressMarkerPath}.tmp`;
  const writeUpdateInProgressMarker = Effect.gen(function* () {
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const contents = yield* encodeUpdateMarker({
      startedAt,
      expiresAt: startedAt + DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
    });
    yield* fileSystem.writeFileString(updateInProgressTempPath, contents);
    yield* fileSystem.rename(updateInProgressTempPath, updateInProgressMarkerPath);
  }).pipe(
    Effect.ensuring(
      fileSystem.remove(updateInProgressTempPath, { force: true }).pipe(Effect.ignore),
    ),
    Effect.catch((error) =>
      logUpdaterWarning("Could not write the update-in-progress marker.", { errorTag: error._tag }),
    ),
  );
  const removeUpdateInProgressMarker = fileSystem
    .remove(updateInProgressMarkerPath, { force: true })
    .pipe(Effect.ignore);

  // Failed or interrupted installs leave no replacement backend; later quits must release the tunnel.
  const removeUpdateRestartMarker = fileSystem
    .remove(updateRestartMarkerPath, { force: true })
    .pipe(Effect.ignore);

  const installRecordPath = environment.path.join(
    updateRestartMarkerDir,
    DESKTOP_UPDATE_INSTALL_RECORD_FILE,
  );
  const writeInstallRecord = (targetVersion: string) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        encodeInstallRecord({
          fromVersion: environment.appVersion,
          targetVersion,
          startedAt: DateTime.toEpochMillis(now),
        }),
      ),
      Effect.flatMap((text) => fileSystem.writeFileString(installRecordPath, text)),
      Effect.catch((error) =>
        logUpdaterWarning("Could not record the update install.", { errorTag: error._tag }),
      ),
    );
  const removeInstallRecord = fileSystem
    .remove(installRecordPath, { force: true })
    .pipe(Effect.ignore);

  const readNotAppliedInstall = Effect.gen(function* () {
    const record = yield* fileSystem
      .readFileString(installRecordPath)
      .pipe(Effect.flatMap(decodeInstallRecord), Effect.option);
    const version = Option.flatMap(record, (value) =>
      Option.fromNullishOr(resolveNotAppliedInstallVersion(value, environment.appVersion)),
    );
    if (Option.isNone(record) || Option.isNone(version)) {
      yield* removeInstallRecord;
      return { version, pendingMs: 0 };
    }
    const { startedAt } = record.value;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const pendingMs =
      startedAt === undefined || !Number.isFinite(startedAt)
        ? 0
        : Math.min(INSTALL_APPLY_GRACE_MS, Math.max(0, startedAt + INSTALL_APPLY_GRACE_MS - now));
    return { version, pendingMs };
  });
  const flagNotAppliedInstall = (version: string) =>
    Ref.set(notAppliedVersionRef, Option.some(version)).pipe(
      Effect.andThen(
        logUpdaterWarning("the last update install did not apply", {
          version: environment.appVersion,
          targetVersion: version,
        }),
      ),
    );

  const baseUpdateState = (channel: DesktopUpdateChannel, disabledReason: Option.Option<string>) =>
    Ref.get(notAppliedVersionRef).pipe(
      Effect.map((notAppliedVersion) => ({
        ...createBaseUpdateState(channel, disabledReason, manualInstall, environment),
        // Callers fall back to the channel's reason only when nothing else turns updates off.
        ...(Option.isSome(disabledReason) &&
        disabledReason.value === Option.getOrUndefined(channelBlockedReason(channel))
          ? { channelBlockedByPolicy: true as const }
          : {}),
        ...Option.match(notAppliedVersion, {
          onNone: () => ({}),
          onSome: (version) => ({ notAppliedVersion: version }),
        }),
      })),
    );

  const sshQuietInstallFenceHeldRef = yield* Ref.make(false);
  const releaseSshQuietInstallFence = Ref.getAndSet(sshQuietInstallFenceHeldRef, false).pipe(
    Effect.flatMap((held) => (held ? sshEnvironment.releaseQuietInstallFence : Effect.void)),
  );

  const resetInstallAction = Effect.all(
    [
      releaseSshQuietInstallFence,
      Ref.set(installRunningBackendsRef, []),
      removeUpdateRestartMarker,
      removeUpdateInProgressMarker,
      removeQuietRelaunchMarker(environment.baseDir).pipe(Effect.provideContext(markerServices)),
      removeInstallRecord,
    ],
    { discard: true },
  ).pipe(
    // Hold the reservation until cleanup ends: an install admitted earlier would have its markers
    // and install record deleted by this cleanup.
    Effect.ensuring(
      Effect.all([finishUpdateAction("install"), Ref.set(desktopState.quitting, false)], {
        discard: true,
      }),
    ),
  );

  const recoverFailedInstall = Effect.fn("desktop.updates.recoverFailedInstall")(function* (
    message: string,
  ) {
    const ownsRecovery = yield* Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) && activeAction.value === "install"
        ? ([true, Option.some<UpdateAction>("install-recovery")] as const)
        : ([false, activeAction] as const),
    );
    if (!ownsRecovery) return;

    // Only a quiet install holds the fence. Native errors can arrive after quitAndInstall returned,
    // so every failure path of a quiet install ends here.
    if (yield* Ref.get(sshQuietInstallFenceHeldRef)) {
      const { downloadedVersion } = yield* Ref.get(updateStateRef);
      yield* Ref.set(quietInstallFailedVersionRef, Option.fromNullishOr(downloadedVersion));
      yield* Ref.set(manualQuietRelaunchVersionRef, Option.none());
    }
    yield* releaseSshQuietInstallFence;
    yield* Ref.set(desktopState.quitting, false);
    yield* removeUpdateRestartMarker;
    yield* removeUpdateInProgressMarker;
    yield* removeQuietRelaunchMarker(environment.baseDir).pipe(
      Effect.provideContext(markerServices),
    );
    yield* removeInstallRecord;
    yield* Effect.gen(function* () {
      const runningInstances = yield* Ref.getAndSet(installRunningBackendsRef, []);
      const instances = (yield* pool.list).filter((instance) =>
        runningInstances.includes(instance),
      );
      const restartExit = yield* Effect.forEach(instances, (instance) => instance.start, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.exit);
      yield* updateState((current) => reduceDesktopUpdateStateOnInstallFailure(current, message));
      if (Exit.isFailure(restartExit)) {
        yield* logUpdaterError("Desktop update install recovery could not restart every backend.");
      }
    }).pipe(
      Effect.catchCause(() =>
        logUpdaterError("Desktop update install recovery failed unexpectedly."),
      ),
      Effect.ensuring(finishUpdateAction("install-recovery")),
    );
  });

  let preparingInstall: { error: Option.Option<unknown> } | undefined;
  const installDownloadedUpdate = (
    expectedVersion?: string,
    quietOptions?: { readonly isStillOccluded: Effect.Effect<boolean> },
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const admission = yield* admitAfterCheck(
          Effect.gen(function* () {
            const state = yield* Ref.get(updateStateRef);
            const activeAction = yield* Ref.get(activeUpdateActionRef);
            const hasExpectedDownload =
              state.downloadedVersion !== null &&
              (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
            if (
              (yield* Ref.get(desktopState.quitting)) ||
              !(yield* Ref.get(updaterConfiguredRef)) ||
              !state.enabled ||
              !hasExpectedDownload
            ) {
              return "refused" as const;
            }
            if (Option.isSome(activeAction)) {
              // A quiet install holds the server's restart lease, so it never waits for a check.
              return activeAction.value === "check" && quietOptions === undefined
                ? ("wait-for-check" as const)
                : ("refused" as const);
            }
            const hasInstallableDownload =
              state.status === "downloaded" ||
              (state.status === "error" &&
                (state.errorContext === null || state.errorContext === "install"));
            if (!hasInstallableDownload) return "refused" as const;
            return (yield* tryStartUpdateAction("install"))
              ? ("admitted" as const)
              : ("refused" as const);
          }),
        );
        if (admission === "refused") {
          return { accepted: false, completed: false, failed: false };
        }

        yield* Ref.set(desktopState.quitting, true);
        yield* Ref.set(installRunningBackendsRef, []);

        return yield* Effect.gen(function* () {
          const { downloadedVersion } = yield* Ref.get(updateStateRef);

          // A quiet install must not cut an SSH tunnel: the fence refuses while one is open or
          // still being created.
          if (quietOptions !== undefined) {
            const fenceAcquired = yield* Effect.uninterruptible(
              sshEnvironment.acquireQuietInstallFence.pipe(
                Effect.tap((acquired) =>
                  acquired ? Ref.set(sshQuietInstallFenceHeldRef, true) : Effect.void,
                ),
              ),
            );
            if (!fenceAcquired) {
              yield* logUpdaterWarning("An SSH tunnel is active; deferring the quiet install.", {
                version: downloadedVersion,
              });
              yield* resetInstallAction;
              return { accepted: false, completed: false, failed: false };
            }
            // The last check before the markers: a window or a cancel can arrive after the
            // observer's check, and the fence can wait while it retires exited tunnels.
            if (!(yield* quietOptions.isStillOccluded) || !(yield* isQuietInstallWanted)) {
              yield* logUpdaterWarning(
                "A window appeared or the request was cancelled; deferring the quiet install.",
                { version: downloadedVersion },
              );
              yield* resetInstallAction;
              return { accepted: false, completed: false, failed: false };
            }
          }

          if (quietOptions !== undefined && downloadedVersion !== null) {
            const markerWritten = yield* writeQuietRelaunchMarker(
              environment.baseDir,
              downloadedVersion,
            ).pipe(
              Effect.provideContext(markerServices),
              Effect.as(true),
              Effect.catch((error) =>
                logUpdaterWarning(
                  "Could not write the quiet relaunch marker; deferring the quiet install.",
                  { errorTag: error._tag },
                ).pipe(Effect.as(false)),
              ),
            );
            // Without the marker the next boot reveals its window, so a quiet install would not be quiet.
            if (!markerWritten) {
              yield* resetInstallAction;
              return { accepted: false, completed: false, failed: false };
            }
          }

          yield* writeUpdateRestartMarker;
          yield* writeUpdateInProgressMarker;
          const state = yield* Ref.get(updateStateRef);
          if (state.downloadedVersion !== null) {
            if (state.message !== null || state.errorContext !== null) {
              yield* setState(
                reduceDesktopUpdateStateOnDownloadComplete(state, state.downloadedVersion),
              );
            }
            yield* writeInstallRecord(state.downloadedVersion);
          }
          // Stop pooled backends and SSH tunnels before quitAndInstall can outrun their scope finalizers.
          const instances = yield* pool.list;
          // stop clears desiredRunning, so retain the recovery set beforehand.
          const runningInstances = yield* Effect.filter(instances, (instance) =>
            instance.snapshot.pipe(Effect.map((snapshot) => snapshot.desiredRunning)),
          );
          yield* Ref.set(installRunningBackendsRef, runningInstances);
          // Finish stopping the backends even when native staging fails. Recovery restarts them.
          const preparation = { error: Option.none<unknown>() };
          preparingInstall = preparation;
          const [prepared] = yield* Effect.all(
            [
              Effect.exit(electronUpdater.prepareInstall),
              Effect.forEach(
                instances,
                (instance) =>
                  instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
                { concurrency: "unbounded" },
              ),
              sshEnvironment.closeAllTunnels,
            ],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                preparingInstall = undefined;
              }),
            ),
          );
          yield* prepared;
          if (Option.isSome(preparation.error)) {
            yield* handleUpdaterError(preparation.error.value);
            return { accepted: true, completed: false, failed: true };
          }
          yield* electronUpdater.quitAndInstall({
            isSilent: true,
            isForceRunAfter: true,
          });
          return { accepted: true, completed: false, failed: false };
        }).pipe(
          Effect.catchTags({
            ElectronUpdaterQuitAndInstallError: Effect.fn("desktop.updates.handleInstallFailure")(
              function* (error) {
                yield* recoverFailedInstall(error.message);
                yield* logUpdaterError(error.message, {
                  errorTag: error._tag,
                  cause: describeUpdateErrorCause(error.cause),
                  channel: error.channel,
                  isSilent: error.isSilent,
                  isForceRunAfter: error.isForceRunAfter,
                });
                return { accepted: true, completed: false, failed: true };
              },
            ),
          }),
          Effect.onInterrupt(() => resetInstallAction),
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              if (Cause.hasInterruptsOnly(cause)) {
                return yield* Effect.failCause(cause);
              }
              const error = new DesktopUpdateUnexpectedActionError({ action: "install", cause });
              yield* recoverFailedInstall(error.message);
              yield* logUpdaterError(error.message, {
                errorTag: error._tag,
                cause: describeUpdateErrorCause(error.cause),
                action: error.action,
              });
              return { accepted: true, completed: false, failed: true };
            }),
          ),
        );
      }),
    ).pipe(Effect.withSpan("desktop.updates.installDownloadedUpdate"));

  const downloadedFileMissing = Ref.get(downloadedFileRef).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: (path) =>
          fileSystem.exists(path).pipe(
            Effect.map((exists) => !exists),
            Effect.orElseSucceed(() => false),
          ),
      }),
    ),
  );

  const installWithExpectedVersion = Effect.fn("desktop.updates.install")(function* (
    expectedVersion?: string,
    quietOptions?: { readonly isStillOccluded: Effect.Effect<boolean> },
  ) {
    if (yield* Ref.get(desktopState.quitting)) {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }
    const notAccepted = Effect.map(Ref.get(updateStateRef), (state) => ({
      accepted: false,
      completed: false,
      failed: false,
      state,
    }));
    // A quiet install holds the server's restart lease, which refuses new work, so it never waits
    // on or competes with another updater action.
    if (quietOptions !== undefined && Option.isSome(yield* Ref.get(activeUpdateActionRef))) {
      return yield* notAccepted;
    }
    const retained = yield* Ref.get(updateStateRef);
    const retainedVersion = retained.downloadedVersion;
    const retainsExpectedDownload =
      retainedVersion !== null &&
      (expectedVersion === undefined || retainedVersion === expectedVersion);
    // A cache cleaner can delete the archive; Squirrel.Mac would then fail every install attempt.
    if (retainsExpectedDownload && (yield* downloadedFileMissing)) {
      if (quietOptions !== undefined) {
        // A newer download can finish during the file check; it must not be marked lost. The
        // finished recovery download re-arms the observer, which tries again.
        if ((yield* Ref.get(updateStateRef)).downloadedVersion === retainedVersion) {
          yield* logUpdaterWarning("the downloaded update file is gone; downloading it again", {
            version: retainedVersion,
          });
          yield* updateState(reduceDesktopUpdateStateOnDownloadLost);
          yield* Effect.forkDetach(downloadAvailableUpdate(true, retainedVersion));
        }
        return yield* notAccepted;
      }
      yield* logUpdaterWarning("the downloaded update file is gone; downloading it again", {
        version: retainedVersion,
      });
      yield* updateState(reduceDesktopUpdateStateOnDownloadLost);
      const download = yield* downloadAvailableUpdate(true, retainedVersion);
      if (!download.completed) {
        return {
          accepted: download.accepted,
          completed: false,
          failed: download.accepted,
          state: yield* Ref.get(updateStateRef),
        };
      }
    }
    const result = yield* installDownloadedUpdate(
      expectedVersion ?? retainedVersion ?? undefined,
      quietOptions,
    );
    return {
      accepted: result.accepted,
      completed: result.completed,
      failed: result.failed,
      state: yield* Ref.get(updateStateRef),
    };
  });

  // A check can fire before the network is back, as right after a wake. It gets one retry.
  const pollForUpdates = Effect.fn("desktop.updates.pollForUpdates")(function* (
    poller: DesktopUpdatePollerError["poller"],
  ) {
    if (!(yield* checkForUpdates(poller))) return;
    if (yield* Ref.get(lastCheckFailedRef)) {
      yield* Effect.sleep(AUTO_UPDATE_RETRY_DELAY);
      if (!(yield* Ref.get(lastCheckFailedRef))) return;
      if (!(yield* checkForUpdates(`${poller}-retry`)) || (yield* Ref.get(lastCheckFailedRef)))
        return;
    }
    const state = yield* Ref.get(updateStateRef);
    if (state.status === "available" && state.availableVersion !== previousInstallTarget) {
      yield* downloadAvailableUpdate(false);
    }
  });

  const forkPoller = (
    poller: DesktopUpdatePollerError["poller"],
    schedule: (poll: Effect.Effect<void>) => Effect.Effect<unknown>,
  ) =>
    schedule(pollForUpdates(poller)).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdatePollerError({ poller, cause });
        return logUpdaterError(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          poller: error.poller,
        });
      }),
      Effect.forkScoped,
    );

  const startUpdatePollers: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    yield* forkPoller("startup", (poll) =>
      Effect.sleep(AUTO_UPDATE_STARTUP_DELAY).pipe(Effect.andThen(poll)),
    );
    yield* forkPoller("poll", (poll) =>
      Effect.sleep(AUTO_UPDATE_POLL_INTERVAL).pipe(Effect.andThen(poll), Effect.forever),
    );
    // A machine that slept through releases checks when it wakes, not at the next interval.
    const resumes = yield* Queue.sliding<void>(1);
    yield* powerMonitor.onSimpleEvent("resume", () => {
      Queue.offerUnsafe(resumes, undefined);
    });
    yield* forkPoller("resume", (poll) =>
      Queue.take(resumes).pipe(
        Effect.andThen(Effect.sleep(AUTO_UPDATE_STARTUP_DELAY)),
        Effect.andThen(poll),
        Effect.forever,
      ),
    );
  }).pipe(Effect.withSpan("desktop.updates.startPollers"));

  const handleUpdateAvailable = Effect.fn("desktop.updates.handleUpdateAvailable")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateAvailable")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring update outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            const checkedAt = yield* currentIsoTimestamp;
            yield* setState(yield* noOfferState(state, checkedAt));
            yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
            return;
          }
          if (isOffered(state) && state.availableVersion === info.version) return;
          // A lagging mirror can offer a build newer than the app but older than its download.
          if (
            state.downloadedVersion !== null &&
            compareSemverVersions(info.version, state.downloadedVersion) < 0
          ) {
            yield* setState(yield* noOfferState(state, yield* currentIsoTimestamp));
            return;
          }

          const checkedAt = yield* currentIsoTimestamp;
          if (manualInstall) {
            yield* setState({
              ...reduceDesktopUpdateStateOnUpdateAvailable(state, info.version, checkedAt),
              status: "manual",
            });
            return;
          }
          const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
            // A mirror's notes come from the offered version's own manifest, not a GitHub feed entry.
            policy.feedUrl !== undefined ? info.releaseNotes : releaseNotesOfOfferedVersion(info),
            info.version,
            state.channel,
            info.releaseDate,
          );
          yield* setState(
            reduceDesktopUpdateStateOnUpdateAvailable(
              state,
              info.version,
              checkedAt,
              releaseNotes,
              omittedReleaseCount,
            ),
          );
          yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
          yield* logUpdaterInfo("update available", {
            version: info.version,
            releaseNoteGroups: releaseNotes.length,
            omittedReleaseCount,
          });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-available", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateNotAvailable = Effect.gen(function* () {
    const checkedAt = yield* currentIsoTimestamp;
    const state = yield* Ref.get(updateStateRef);
    yield* setState(yield* noOfferState(state, checkedAt));
    yield* Ref.set(lastLoggedDownloadMilestoneRef, -1);
    yield* logUpdaterInfo("no updates available");
  }).pipe(Effect.withSpan("desktop.updates.handleUpdateNotAvailable"));

  const handleUpdaterError = Effect.fn("desktop.updates.handleUpdaterError")(function* (
    cause: unknown,
  ) {
    const activeAction = yield* activeUpdateAction;
    const error = new DesktopUpdaterReportedError({
      operation: Option.match(activeAction, {
        onNone: () => "background" as const,
        onSome: (action) => (action === "install-recovery" ? "install" : action),
      }),
      cause,
    });
    if (Option.isSome(activeAction) && activeAction.value === "install") {
      yield* recoverFailedInstall(error.message);
      yield* logUpdaterError(error.message, {
        errorTag: error._tag,
        cause: describeUpdateErrorCause(error.cause),
        operation: error.operation,
      });
      return;
    }

    if (Option.isNone(activeAction)) {
      const checkedAt = yield* currentIsoTimestamp;
      yield* updateState(({ trackMismatch: _trackMismatch, ...current }) => ({
        ...current,
        status: "error",
        message: error.message,
        checkedAt,
        downloadPercent: null,
        errorContext: current.errorContext,
        canRetry: getCanRetryFromState(current),
      }));
    }

    yield* logUpdaterError(error.message, {
      errorTag: error._tag,
      cause: describeUpdateErrorCause(error.cause),
      operation: error.operation,
    });
  });

  const handleDownloadProgress = Effect.fn("desktop.updates.handleDownloadProgress")(function* (
    raw: unknown,
  ) {
    yield* decodeDownloadProgressInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyDownloadProgress")(function* (progress) {
          const state = yield* Ref.get(updateStateRef);
          const percent = Math.floor(progress.percent);
          if (shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null) {
            yield* setState(reduceDesktopUpdateStateOnDownloadProgress(state, progress.percent));
          }
          const milestone = percent - (percent % 10);
          const lastLoggedMilestone = yield* Ref.get(lastLoggedDownloadMilestoneRef);
          if (milestone > lastLoggedMilestone) {
            yield* Ref.set(lastLoggedDownloadMilestoneRef, milestone);
            yield* logUpdaterInfo("download progress", { percent });
          }
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "download-progress", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  const handleUpdateDownloaded = Effect.fn("desktop.updates.handleUpdateDownloaded")(function* (
    raw: unknown,
  ) {
    yield* decodeUpdateInfo(raw).pipe(
      Effect.flatMap(
        Effect.fn("desktop.updates.applyUpdateDownloaded")(function* (info) {
          const state = yield* Ref.get(updateStateRef);
          // A download can finish after its track switch moved on; never offer that build.
          if (!(yield* offerable(info.version, state))) {
            yield* logUpdaterInfo("ignoring download outside the selected channel or its floor", {
              version: info.version,
              channel: state.channel,
            });
            // Its progress events left the updater "downloading", which would block every check.
            if (state.status === "downloading") {
              yield* setState(
                reduceDesktopUpdateStateOnNoUpdate(state, yield* currentIsoTimestamp),
              );
            }
            return;
          }
          yield* Ref.set(downloadedFileRef, Option.fromNullishOr(info.downloadedFile));
          yield* setState(reduceDesktopUpdateStateOnDownloadComplete(state, info.version));
          yield* logUpdaterInfo("update downloaded", { version: info.version });
        }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdateEventHandlingError({ event: "update-downloaded", cause });
        return logUpdaterWarning(error.message, {
          errorTag: error._tag,
          cause: describeUpdateErrorCause(error.cause),
          event: error.event,
        });
      }),
    );
  });

  return DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    isActionActive: activeUpdateAction.pipe(Effect.map(Option.isSome)),
    isInstallActive: activeUpdateAction.pipe(
      Effect.map((action) => Option.isSome(action) && action.value === "install"),
    ),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(stateChanges);
        const latest = yield* Ref.get(updateStateRef);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => resolveStateDisabledReason(state.channel)),
    ),
    configure: Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      // Runs synchronously up to the first await, so a check's outcome is applied before the
      // check's promise resolves and wakes the actions waiting on it.
      const runEffect = (effect: Effect.Effect<void>) => {
        void Effect.runPromiseWith(context)(effect);
      };

      const notAppliedInstall = yield* readNotAppliedInstall;
      // During the install grace period the old app may still be running.
      previousInstallTarget = Option.getOrUndefined(notAppliedInstall.version);
      if (Option.isSome(notAppliedInstall.version)) {
        if (notAppliedInstall.pendingMs === 0) {
          yield* flagNotAppliedInstall(notAppliedInstall.version.value);
        } else {
          // Decide once the installer has had time to finish; it usually ends this process first.
          yield* Effect.sleep(Duration.millis(notAppliedInstall.pendingMs)).pipe(
            Effect.andThen(readNotAppliedInstall),
            Effect.flatMap(({ version, pendingMs }) =>
              Option.isNone(version) || pendingMs > 0
                ? Effect.void
                : flagNotAppliedInstall(version.value).pipe(
                    Effect.andThen(
                      updateState((state) => ({ ...state, notAppliedVersion: version.value })),
                    ),
                  ),
            ),
            Effect.forkScoped,
          );
        }
      }

      if (mockUpdates) {
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: `http://localhost:${config.mockUpdateServerPort}`,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      } else if (policy.feedUrl !== undefined) {
        // The administrator's mirror replaces the GitHub feed baked into app-update.yml.
        yield* electronUpdater.setFeedURL({
          provider: "generic",
          url: policy.feedUrl,
        } as ElectronUpdater.ElectronUpdaterFeedUrl);
      }

      const settings = yield* desktopSettings.get;
      yield* Ref.set(quietRelaunchStatusRef, {
        automation: effectiveAutomationMode(settings.updateAutomation),
        armed: false,
        manual: false,
        supported: quietInstallSupported,
        blockers: [],
      });
      const disabledReason = yield* resolveDisabledReason;
      // A blocked nightly channel still lets the user switch back to stable, so it stays updatable.
      yield* Ref.set(
        desktopState.canInstallUpdates,
        !manualInstall && Option.isNone(disabledReason),
      );
      yield* setState(
        yield* baseUpdateState(
          settings.updateChannel,
          Option.orElse(disabledReason, () => channelBlockedReason(settings.updateChannel)),
        ),
      );
      if (Option.isSome(disabledReason)) {
        // The menu loads the saved language after the updater publishes its initial state.
        const refreshMessage = Effect.gen(function* () {
          const message = Option.getOrNull(yield* resolveDisabledReason);
          const state = yield* Ref.get(updateStateRef);
          if (state.status === "disabled" && state.message !== message) {
            yield* setState({ ...state, message });
          }
        });
        const unsubscribe = onLocaleChange(() => runEffect(refreshMessage));
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        return;
      }
      yield* Ref.set(updaterConfiguredRef, true);

      yield* electronUpdater.setAutoDownload(false);
      yield* electronUpdater.setAutoInstallOnAppQuit(false);
      yield* applyAutoUpdaterChannel(settings.updateChannel);
      yield* electronUpdater.setDisableDifferentialDownload(
        isArm64HostRunningIntelBuild(environment.runtimeInfo),
      );

      if (isArm64HostRunningIntelBuild(environment.runtimeInfo)) {
        yield* logUpdaterInfo(
          "Apple Silicon host detected while running Intel build; updates will switch to arm64 packages",
        );
      }

      yield* electronUpdater.on("checking-for-update", () => {
        runEffect(
          logUpdaterInfo("looking for updates").pipe(
            Effect.withSpan("desktop.updates.handleCheckingForUpdate"),
          ),
        );
      });
      yield* electronUpdater.on("update-available", (info: unknown) => {
        runEffect(handleUpdateAvailable(info));
      });
      yield* electronUpdater.on("update-not-available", () => {
        runEffect(handleUpdateNotAvailable);
      });
      yield* electronUpdater.on("error", (error: unknown) => {
        // A forwarded native error must not restart a backend that is still stopping.
        if (preparingInstall) preparingInstall.error = Option.some(error);
        else runEffect(handleUpdaterError(error));
      });
      if (manualInstall) return yield* startUpdatePollers;
      yield* electronUpdater.on("download-progress", (progress: unknown) => {
        runEffect(handleDownloadProgress(progress));
      });
      yield* electronUpdater.on("update-downloaded", (info: unknown) => {
        runEffect(handleUpdateDownloaded(info));
      });

      yield* startUpdatePollers;
    }).pipe(Effect.withSpan("desktop.updates.configure")),
    setChannel: Effect.fn("desktop.updates.setChannel")(function* (
      nextChannel: DesktopUpdateChannel,
      options?: { readonly minimumVersion?: string | undefined },
    ) {
      yield* Effect.annotateCurrentSpan({ channel: nextChannel });
      if (Option.isSome(channelBlockedReason(nextChannel))) {
        return yield* new DesktopUpdateChannelManagedError({
          channel: nextChannel,
          policyMessage: policy.message ?? "Your administrator manages T3 Code updates.",
        });
      }
      // A background check holds the updater only briefly, so wait it out instead of refusing.
      const activeAction = yield* tryStartChannelChange.pipe(
        Effect.repeat({
          while: (active) => Option.isSome(active) && active.value === "check",
          schedule: Schedule.spaced(CHANNEL_CHANGE_RETRY_DELAY),
          times: CHANNEL_CHANGE_RETRIES,
        }),
      );
      if (Option.isSome(activeAction)) {
        return yield* new DesktopUpdateActionInProgressError({
          action: activeAction.value === "install-recovery" ? "install" : activeAction.value,
          requestedChannel: nextChannel,
        });
      }

      return yield* Effect.gen(function* () {
        const previousFloor = yield* Ref.getAndSet(
          releaseFloorRef,
          Option.fromNullishOr(options?.minimumVersion),
        );
        const state = yield* Ref.get(updateStateRef);
        const retained = state.downloadedVersion ?? state.availableVersion;
        // A build from another track re-checks, so retrying a track switch finds an older release.
        // So does a retained offer below the new floor, which must not install.
        if (
          nextChannel === state.channel &&
          nextChannel === desktopUpdateChannelOf(environment.appVersion) &&
          (retained === null || (yield* offerable(retained, state)))
        ) {
          return state;
        }

        yield* desktopSettings.setUpdateChannel(nextChannel).pipe(
          Effect.onError(() => Ref.set(releaseFloorRef, previousFloor)),
          Effect.mapError(
            (cause) => new DesktopUpdateChannelPersistenceError({ channel: nextChannel, cause }),
          ),
        );

        const disabledReason = yield* resolveDisabledReason;
        yield* setState(yield* baseUpdateState(nextChannel, disabledReason));

        if (Option.isSome(disabledReason) || !(yield* Ref.get(updaterConfiguredRef))) {
          return yield* Ref.get(updateStateRef);
        }

        yield* applyAutoUpdaterChannel(nextChannel);
        // Only leaving the running build's track can need an older release.
        yield* checkForUpdates(
          "channel-change",
          "held",
          nextChannel !== desktopUpdateChannelOf(environment.appVersion),
        );
        return yield* Ref.get(updateStateRef);
      }).pipe(Effect.ensuring(finishUpdateAction("channel")));
    }),
    setAutomationMode: Effect.fn("desktop.updates.setAutomationMode")(function* (
      mode: DesktopUpdateAutomationMode,
    ) {
      yield* desktopSettings.setUpdateAutomation(mode);
      if (mode === "notify") yield* Ref.set(manualQuietRelaunchVersionRef, Option.none());
      return yield* refreshQuietRelaunchStatus(mode);
    }),
    getAutomationMode,
    armQuietRelaunch: Effect.gen(function* () {
      const { status, downloadedVersion } = yield* Ref.get(updateStateRef);
      if (quietInstallSupported && status === "downloaded" && downloadedVersion !== null) {
        yield* Ref.set(manualQuietRelaunchVersionRef, Option.some(downloadedVersion));
        yield* Ref.set(quietInstallFailedVersionRef, Option.none());
      }
      return yield* refreshQuietRelaunchStatus();
    }).pipe(Effect.withSpan("desktop.updates.armQuietRelaunch")),
    // Publishing the new state reaches QuietRelaunchObserver, whose check clears a pending settle.
    cancelQuietRelaunch: Ref.set(manualQuietRelaunchVersionRef, Option.none()).pipe(
      Effect.andThen(refreshQuietRelaunchStatus()),
      Effect.withSpan("desktop.updates.cancelQuietRelaunch"),
    ),
    isQuietRelaunchArmed: isManualQuietRelaunchArmed,
    quietInstallVersion,
    setQuietRelaunchStatus: Effect.fn("desktop.updates.setQuietRelaunchStatus")(function* (
      published: Omit<DesktopQuietRelaunchStatus, "supported">,
    ) {
      const status = { ...published, supported: quietInstallSupported };
      const previous = yield* Ref.get(quietRelaunchStatusRef);
      const unchanged =
        previous.automation === status.automation &&
        previous.armed === status.armed &&
        previous.manual === status.manual &&
        previous.blockers.length === status.blockers.length &&
        previous.blockers.every((blocker, index) => blocker === status.blockers[index]);
      if (unchanged) return;
      yield* Ref.set(quietRelaunchStatusRef, status);
      yield* updateState((current) => ({
        ...current,
        quietRelaunch: status,
      }));
    }),
    check: Effect.fn("desktop.updates.check")(function* (
      reason: string,
      options?: { readonly allowDowngrade?: boolean },
    ) {
      yield* Effect.annotateCurrentSpan({ reason });
      if (!(yield* Ref.get(updaterConfiguredRef))) {
        return {
          checked: false,
          state: yield* Ref.get(updateStateRef),
        };
      }
      const checked = yield* checkForUpdates(reason, "acquire", options?.allowDowngrade === true);
      return {
        checked,
        state: yield* Ref.get(updateStateRef),
      };
    }),
    download: Effect.gen(function* () {
      const result = yield* downloadAvailableUpdate(true);
      return {
        accepted: result.accepted,
        completed: result.completed,
        state: yield* Ref.get(updateStateRef),
      };
    }).pipe(Effect.withSpan("desktop.updates.download")),
    install: installWithExpectedVersion().pipe(
      Effect.map(({ accepted, completed, state }) => ({ accepted, completed, state })),
    ),
    installPrepared: Effect.fn("DesktopUpdates.installPrepared")(function (expectedVersion) {
      return installWithExpectedVersion(expectedVersion);
    }),
    installQuiet: Effect.fn("DesktopUpdates.installQuiet")(function* (options) {
      if (!quietInstallSupported) {
        return {
          accepted: false,
          completed: false,
          failed: false,
          state: yield* Ref.get(updateStateRef),
        };
      }
      return yield* installWithExpectedVersion(options.expectedVersion, {
        isStillOccluded: options.isStillOccluded,
      });
    }),
  });
});

export const layer = Layer.effect(DesktopUpdates, make);
