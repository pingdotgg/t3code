import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/T3Platform";

/** The device's network path: `status` is online, offline or unknown; `kind` the interface in use. */
export interface NetworkPath {
  readonly status: string;
  readonly kind: string;
}

/** What the relay needs to know about this build to reach it with pushes. */
export interface AppBuild {
  readonly bundleId: string;
  readonly version: string;
  readonly systemVersion: string;
  readonly deviceName: string;
  /** `sandbox` for Debug builds, `production` for Release (TestFlight and the App Store). */
  readonly apsEnvironment: string;
}

/** A prefetched startup HTTP GET response captured before JS booted. */
export interface PrefetchedHttpResponse {
  readonly status: number;
  readonly body: string;
  readonly contentType: string;
}

/** A home-screen quick action / launcher shortcut item. */
export interface AppShortcutItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
  /** SF Symbol name on iOS, drawable resource name on Android, or empty string for default. */
  readonly icon: string;
}

/** A conversation or project target advertised to the OS share sheet (iOS Siri Suggestions, Android Direct Share). */
export interface ShareTargetItem {
  /** Stable target identifier, e.g. `t3:thread:<env>:<thread>` or `t3:project:<env>:<project>`. */
  readonly id: string;
  /** Display title shown on the share-sheet bubble. */
  readonly title: string;
  /** Secondary label (e.g. project or environment name), or empty string. */
  readonly subtitle: string;
  /** Target kind (`thread` or `project`). */
  readonly kind: string;
  /** 1–2 character uppercase monogram rendered into the native avatar icon. */
  readonly monogram: string;
  /** Deterministic seed for avatar tint color. */
  readonly avatarSeed: string;
}

/** An item shared into T3 Code from another app via iOS Share Extension or Android Share Intent. */
export interface IncomingSharePayload {
  /**
   * `text`, `url`, `image`, `video`, `audio`, or `file`. Android also reports `too-large` for a file
   * over the attachment limit, which it stops reading there and does not keep.
   */
  readonly shareType: string;
  /** Shared text, URL string, or file:// URI. */
  readonly value: string;
  /** MIME type when known, or empty string. */
  readonly mimeType: string;
  /** Original filename when known, or empty string. */
  readonly originalName: string;
  /** Byte size when known, or -1. */
  readonly sizeBytes: number;
}

/** Platform services Hermes lacks under Nitro UI: secure randomness, digests, P-256 and secret storage. */
@iOS({ language: "swift", implementation: { className: "HybridT3Platform" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3Platform" } })
export declare class T3Platform extends HybridObject {
  public constructor();

  /** Emits a native trace event for a fixed startup milestone. */
  markStartupPhase(phase: string): void;

  /** Marks when the Chats screen has submitted its first fully live shell to native UI. */
  markLiveThreadShellSubmitted(): void;

  /** Consumes a completed cold-start GET prefetch synchronously if it already finished. */
  takePrefetchedGetSync(url: string): PrefetchedHttpResponse | undefined;

  /** Consumes an in-flight or completed cold-start GET prefetch for `url`, if available. */
  takePrefetchedGet(url: string): Promise<PrefetchedHttpResponse | undefined>;

  /** `length` bytes from the platform's CSPRNG. */
  randomBytes(length: number): ArrayBuffer;

  /** `MD5`, `SHA-1`, `SHA-256`, `SHA-384` or `SHA-512` of `data`. Throws for other names. */
  digest(algorithm: string, data: ArrayBuffer): ArrayBuffer;

  /** Reads a secret stored by {@linkcode setSecureItem}, or `undefined` when absent. */
  getSecureItem(key: string): string | undefined;

  /** Stores a secret readable after first unlock, on this device only. */
  setSecureItem(key: string, value: string): void;

  removeSecureItem(key: string): void;

  /** A new P-256 key: the 32-byte private scalar followed by the 65-byte uncompressed public point. */
  generateDpopKey(): ArrayBuffer;

  /** Whether `publicKey` (65-byte uncompressed point) belongs to the 32-byte `privateKey`. */
  dpopKeyMatches(privateKey: ArrayBuffer, publicKey: ArrayBuffer): boolean;

  /** ES256 over `signingInput`, as the raw 64-byte `r‖s` pair. */
  signDpop(privateKey: ArrayBuffer, signingInput: ArrayBuffer): ArrayBuffer;

  /**
   * The text of the cache file at `path` (relative to the app's cache directory), decompressed if
   * needed, or `undefined`. Off the main thread.
   */
  readCacheFile(path: string): Promise<string | undefined>;

  /**
   * The cache file at `path`, read on the calling thread. Only for a small file the launch
   * cannot wait a turn for.
   */
  readCacheFileSync(path: string): string | undefined;

  /** Writes the cache file at `path` atomically, creating its directories. Off the main thread. */
  writeCacheFile(path: string, contents: string): Promise<void>;
  /**
   * Same, but compressed on disk. Only for data that can be fetched again: an app version from
   * before this cannot read it.
   */
  writeCompressedCacheFile(path: string, contents: string): Promise<void>;
  writeCacheFileBytes(path: string, contents: ArrayBuffer): Promise<void>;

  /**
   * The text of the file `name` in the app's documents directory, or `undefined`. The OS can purge
   * the cache directory; it never purges this one. Off the main thread.
   */
  readDocumentFile(name: string): Promise<string | undefined>;

  /** Writes the documents file `name` atomically. Off the main thread. */
  writeDocumentFile(name: string, contents: string): Promise<void>;

  /** The bytes of the cache file at `path`. Off the main thread. */
  readCacheFileBytes(path: string): Promise<ArrayBuffer>;

  /** Copy a cached file for preview and return its file URL. Remove the copy on dismissal. */
  copyCacheFile(path: string, destination: string): Promise<string>;

  /**
   * POSTs the cache file at `path` as the body to `url` with `contentType`, reporting the sent
   * fraction; resolves the HTTP status. {@linkcode cancelUpload} with the same `id` aborts it.
   */
  uploadCacheFile(
    id: string,
    url: string,
    path: string,
    contentType: string,
    onProgress: (fraction: number) => void,
  ): Promise<number>;

  /** Aborts the upload started with `id`; its promise rejects. Unknown ids are fine. */
  cancelUpload(id: string): void;

  /** The total size in bytes of the cache file or directory at `path`; 0 when absent. */
  cacheFilesSize(path: string): Promise<number>;

  /** The installed binary's version and build, e.g. `1.0 (4)`. */
  appVersion(): string;

  /** Removes the cache file or directory at `path`; absent paths are fine. Off the main thread. */
  removeCacheFiles(path: string): Promise<void>;

  /** The app's state: `active`, `inactive` or `background`. */
  getAppState(): string;

  /**
   * Milliseconds spent in `background` before the most recent transition to `active`, recorded
   * natively so iOS background suspension cannot skew JS timestamps. `undefined` when the last
   * activation did not come from `background` (e.g. Control Center or initial launch).
   */
  getLastBackgroundDurationMs(): number | undefined;

  /** Calls `listener` on the main thread with each new app state; `undefined` removes it. */
  setAppStateListener(listener: ((state: string) => void) | undefined): void;

  /** The current network path (`unknown` until the first update). */
  getNetworkPath(): NetworkPath;

  /** Calls `listener` with each network path change, including interface moves; `undefined` removes it. */
  setNetworkPathListener(listener: ((path: NetworkPath) => void) | undefined): void;

  /** Opens `url` with the system (Safari or the app that claims it); resolves whether it opened. */
  openURL(url: string): Promise<boolean>;

  /** Opens this app's page in the Settings app, e.g. after a permission was denied. */
  openAppSettings(): void;

  /** Asks the store for its rating sheet, which it may decline to show without saying so. */
  requestReview(): Promise<void>;

  /** The newer version code Google Play offers. Rejects when Play did not install the app. */
  readPlayStoreUpdate(): Promise<number | undefined>;

  /** Puts `text` on the clipboard, with a success haptic like apps/mobile's copyTextWithHaptic. */
  copyText(text: string): void;

  /** The clipboard's text, or undefined when it holds none (iOS may ask the user first). */
  pastedText(): Promise<string | undefined>;

  getAppBuild(): AppBuild;

  /**
   * Calls `listener` with each URL that opens the app, starting with any that arrived before it
   * was set (the cold-start link); `undefined` removes it.
   */
  setOpenURLListener(listener: ((url: string) => void) | undefined): void;

  /** `granted`, `denied` or `undetermined`. */
  getNotificationPermission(): Promise<string>;

  /** Asks for alerts, badges and sounds when undetermined; resolves the resulting permission. */
  requestNotificationPermission(): Promise<string>;

  /** Registers with APNs; resolves the device token as hex, or rejects with APNs' error. */
  registerForPushNotifications(): Promise<string>;

  /**
   * Calls `listener` with the JSON of each opened notification's `body` (the relay's
   * `{ environmentId, threadId, deepLink }`), starting with the tap that launched the app.
   */
  setNotificationResponseListener(listener: ((body: string) => void) | undefined): void;

  /** A notification whose `deepLink` is this path is not shown while the app is in front. */
  setForegroundSuppressedDeepLink(deepLink: string | undefined): void;

  /**
   * Streams accelerometer samples in g (gravity included) at ~20 Hz while set; stops the sensor
   * immediately when cleared (`undefined`). Used for shake detection in DevicePreview.
   */
  setAccelerometerListener(
    listener: ((x: number, y: number, z: number, timestampMs: number) => void) | undefined,
  ): void;

  /** Whether Material You dynamic system colors are available on this device (Android 12+). */
  isSystemColorsAvailable(): boolean;

  /** JSON `{ light, dark }` Material You palettes from Android system colors, or `""` when unavailable. */
  getSystemColorPalettesJson(): string;

  /** Device manufacturer (e.g. `"Apple"`, `"samsung"`, `"Google"`). */
  deviceManufacturer(): string;

  /** Registers a bundled Nitro font asset with the system font manager for native views. */
  registerFontAsset(assetName: string): boolean;

  /**
   * Publishes a JSON widget snapshot for `kind` (`AgentActivity` or `SubscriptionUsage`) and asks
   * the OS widget host to reload. `expiryTimestampsMs` schedules future refresh/expiry wakeups.
   * Always performs disk/IPC work off the JS/main critical path.
   */
  setWidgetSnapshot(kind: string, json: string, expiryTimestampsMs: number[]): void;

  /** Whether the user has a widget of `kind` on a Home Screen. True when the OS cannot say. */
  hasInstalledWidget(kind: string): Promise<boolean>;

  /** Whether iOS ActivityKit Live Activities (or Android notifications) are currently enabled. */
  areLiveActivitiesEnabled(): boolean;

  /**
   * Starts a new `AgentActivity` Live Activity with initial `propsJson` and `staleDateMs` epoch
   * timestamp. Returns the ActivityKit activity id, or `undefined` when unavailable.
   */
  startAgentLiveActivity(propsJson: string, staleDateMs: number): Promise<string | undefined>;

  /** Updates an existing `AgentActivity` Live Activity by id. */
  updateAgentLiveActivity(
    activityId: string,
    propsJson: string,
    staleDateMs: number,
  ): Promise<void>;

  /** Immediately ends all active or ended `AgentActivity` Live Activities. */
  endAllAgentLiveActivities(): Promise<void>;

  /** Dismisses any `.ended` `AgentActivity` Live Activities still frozen on the Lock Screen. */
  dismissEndedAgentLiveActivities(): void;

  /** Returns ids of currently active or stale `AgentActivity` Live Activities. */
  getActiveAgentLiveActivityIds(): string[];

  /** Returns the current hex push token for `activityId`, or `undefined` if not yet minted. */
  getAgentLiveActivityPushToken(activityId: string): string | undefined;

  /**
   * Observes Live Activity push token generation and rotation (`activityId`, `pushToken` hex).
   * Pass `undefined` to stop listening.
   */
  setLiveActivityPushTokenListener(
    listener: ((activityId: string, pushToken: string) => void) | undefined,
  ): void;

  /** Configures Android native agent-activity FCM push handling and ongoing Live Updates card. */
  configureAndroidAgentNotifications(
    deviceId: string,
    userId: string,
    scheme: string,
    ongoingEnabled: boolean,
  ): void;

  /** Clears Android native agent-activity notifications and stored relay identity. */
  clearAndroidAgentNotifications(): void;

  /** Opens Android 16+ Live Update / promoted notification settings; returns false when unsupported. */
  openAndroidLiveUpdateSettings(): boolean;

  /** Returns pending payloads handed off by the iOS Share Extension or Android Share Intent. */
  getIncomingSharePayloads(): IncomingSharePayload[];

  /** Returns the target id chosen in the OS share sheet for the pending share batch, if any. */
  getIncomingShareTargetId(): string | undefined;

  /** Clears acknowledged native incoming-share payloads and any associated target id. */
  clearIncomingSharePayloads(): void;

  /** Calls `listener` whenever a new incoming share arrives while the app is running. */
  setIncomingShareListener(listener: (() => void) | undefined): void;

  /**
   * Donates a real user interaction with a conversation/project target to the OS share sheet
   * (iOS `INSendMessageIntent` via `INInteraction`). No-op on Android, which uses `setDirectShareTargets`.
   */
  donateShareTarget(target: ShareTargetItem): void;

  /** Removes deleted or renamed share targets from OS share-sheet suggestions. */
  removeShareTargets(ids: string[]): void;

  /**
   * Publishes long-lived Direct Share targets on Android alongside launcher shortcuts without
   * displacing launcher quick actions. No-op on iOS (which uses interaction donations).
   */
  setDirectShareTargets(targets: ShareTargetItem[]): void;

  /** Removes a temporary file at `uri` if it resides in an app-owned cache or App Group directory. */
  removeFileAtUri(uri: string): Promise<void>;

  /** Publishes dynamic Home Screen Quick Actions (iOS) or Launcher Shortcuts (Android). */
  setAppShortcuts(items: AppShortcutItem[]): void;

  /** Calls `listener` with the `href` of each invoked quick action / shortcut, including cold start. */
  setAppShortcutListener(listener: ((href: string) => void) | undefined): void;

  /** iOS: threads, projects and tasks App Intent pickers offer, plus agent status. Android: no-op. */
  setIntentCatalog(json: string): void;

  /** iOS: calls `listener` with `{ id, request }` for each App Intent run, including cold start. */
  setIntentListener(listener: ((envelopeJson: string) => void) | undefined): void;

  /** Answers an intent from `setIntentListener` with `{ ok, message? }`. */
  resolveIntent(id: string, replyJson: string): void;

  /**
   * Taps on interactive Home Screen widgets the server has not seen yet:
   * `{ [key]: { rev, items: { "element.item": { text, done } }, counters: { element: { label, value } } } }`.
   */
  readHomeWidgetEdits(): string;

  /**
   * Drops the edits of these widget keys after they synced or their widget was deleted, skipping
   * any whose `rev` moved past the one given because a tap landed meanwhile.
   */
  removeHomeWidgetEdits(keys: string[], revs: number[]): void;
  /**
   * Asks the launcher to place a Home Screen widget already showing this widget key. False when
   * the platform or launcher can't, as on iOS, where the user adds widgets themselves.
   */
  requestPinHomeWidget(key: string): boolean;
}
