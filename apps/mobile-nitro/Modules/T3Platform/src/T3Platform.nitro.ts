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

/** Platform services Hermes lacks under React Nitro: secure randomness, digests, P-256 and secret storage. */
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

  /** The cache file at `path` (relative to the app's cache directory), or `undefined`. Off the main thread. */
  readCacheFile(path: string): Promise<string | undefined>;

  /** Writes the cache file at `path` atomically, creating its directories. Off the main thread. */
  writeCacheFile(path: string, contents: string): Promise<void>;

  /** The bytes of the cache file at `path`. Off the main thread. */
  readCacheFileBytes(path: string): Promise<ArrayBuffer>;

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
}
