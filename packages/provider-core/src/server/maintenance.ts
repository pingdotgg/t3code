import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as Effect from "effect/Effect";

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
  /** undefined defers to npm; null means the installer could not determine the latest version. */
  readonly latestVersion?: string | null;
  /**
   * Deferred until update checks are enabled; `null` falls back to
   * `latestVersion`, then npm.
   */
  readonly lookupLatestVersion?: Effect.Effect<string | null>;
  /**
   * Fetches the installer metadata `lookupLatestVersion` reads. It writes to the host, so only an
   * explicit update check runs it, once per `key` for lookups that share an installation.
   */
  readonly refreshLatestVersionSource?: {
    readonly key: string;
    /** The update lock of the installation `run` writes to. */
    readonly lockKey: string;
    readonly run: Effect.Effect<void>;
  };
  /** Separates installer release channels that share an update command. */
  readonly latestVersionCacheKey?: string;
  /** Fail closed when the live version lookup cannot verify what an unpinned updater would install. */
  readonly requireVerifiedLatestVersion?: boolean;
  readonly compareVersions?: (current: string, latest: string) => number;
  /** Resolved executable path for advisories when no update command is proven. */
  readonly installPath?: string;
  /** Names the installation the launched command runs, alike across T3 servers and versions. */
  readonly commandPath?: string;
  /** Displayed for manual updates; never executed by T3 Code. */
  readonly manualCommand?: string;
  /** Runs inside the command's installation gate. Return false to keep the original failure. */
  readonly recoverCommandFailure?: (input: {
    readonly exitCode: number | null;
    readonly stderr: string;
    readonly stdout: string;
    readonly onProgress: (message: string) => Effect.Effect<void>;
    readonly canInstall: (version: string) => Effect.Effect<boolean>;
  }) => Effect.Effect<boolean, Error>;
  /** Updates a runtime T3 Code installed itself, used when there is no `update` command. */
  readonly managedUpdate?: ProviderMaintenanceManagedAction;
}

export interface ProviderMaintenanceManagedAction {
  readonly lockKey: string;
  /** Completes once the new runtime is installed. `onProgress` takes each step's status line. */
  readonly run: (
    onProgress: (message: string) => Effect.Effect<void>,
  ) => Effect.Effect<void, Error>;
}

export interface ProviderMaintenanceCommandAction {
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
  /** The provider's environment, including its PATH and custom home. */
  readonly env?: NodeJS.ProcessEnv;
}
