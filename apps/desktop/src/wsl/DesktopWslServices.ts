// Service tags and shared constants for WSL. Kept separate from the Windows-only implementations
// so macOS and Linux main-process startup does not load WSL orchestration or SSH script builders.
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { WslDistro } from "./wslPathParsing.ts";

export const WSL_RUNTIME_CURRENT_LINK = "current";
export const WSL_INSTANCE_ID_PREFIX = "wsl:";

export interface EnsureWslNodePtyOptions {
  readonly allowBuild?: boolean;
  readonly nodeEngineRange?: string | null;
}

export interface WslRuntimeArchive {
  readonly windowsPath: string;
  readonly runtimeId: string;
  readonly sha256: string;
}

export interface WslRuntimeFailure {
  readonly ok: false;
  readonly reason: string;
  readonly timedOut?: boolean;
}

export type PrepareWslRuntimeResult =
  | { readonly ok: true; readonly linuxAppRoot: string }
  | WslRuntimeFailure;

export type EnsureWslNodePtyResult =
  | {
      readonly ok: true;
      readonly nodePath: string;
      readonly resolvedPath: string;
      readonly t3Home: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly fatal: boolean;
      readonly retryLimit?: number;
    };

export type ProbeWslRuntimeResult =
  | { readonly ok: true; readonly resolvedPath: string; readonly t3Home: string | null }
  | WslRuntimeFailure;

export class DesktopWslDistroListError extends Schema.TaggedError<DesktopWslDistroListError>()(
  "DesktopWslDistroListError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class DesktopWslEnvironment extends Context.Service<
  DesktopWslEnvironment,
  {
    // The startup check, read synchronously: it decides which primary this launch runs.
    readonly isAvailable: Effect.Effect<boolean>;
    // WSL can be uninstalled or installed while Desktop runs, and wsl.exe without WSL opens a
    // Windows install prompt. Ask this, which never runs wsl.exe, before anything that does.
    readonly recheckAvailability: Effect.Effect<boolean>;
    // UX-only best effort; health checks need probeDistros to distinguish failures from an empty installation.
    readonly listDistros: Effect.Effect<readonly WslDistro[]>;
    readonly probeDistros: Effect.Effect<readonly WslDistro[], DesktopWslDistroListError>;
    readonly preWarm: (distro: string | null) => Effect.Effect<void>;
    readonly windowsToWslPath: (
      distro: string | null,
      windowsPath: string,
    ) => Effect.Effect<Option.Option<string>, Cause.TimeoutError>;
    readonly getUserHome: (distro: string | null) => Effect.Effect<Option.Option<string>>;
    // Use the distro IP to avoid unreliable wslhost localhost forwarding.
    readonly getDistroIp: (distro: string | null) => Effect.Effect<Option.Option<string>>;
    // A null t3Home means the distro's login shell has no absolute T3CODE_HOME, so ~/.t3 applies.
    readonly prepareRuntime: (
      distro: string | null,
      archive: WslRuntimeArchive,
      t3Home: string | null,
    ) => Effect.Effect<PrepareWslRuntimeResult>;
    readonly pruneRuntimes: (
      distro: string | null,
      runtimeId: string,
      t3Home: string | null,
    ) => Effect.Effect<void>;
    readonly probeRuntime: (distro: string | null) => Effect.Effect<ProbeWslRuntimeResult>;
    readonly ensureNodePty: (
      distro: string | null,
      linuxAppRoot: string,
      options?: EnsureWslNodePtyOptions,
    ) => Effect.Effect<EnsureWslNodePtyResult>;
  }
>()("@t3tools/desktop/wsl/DesktopWslServices/DesktopWslEnvironment") {}

export type WslServerTreeResult =
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly reason: string; readonly fatal: boolean };

export class DesktopWslServerTree extends Context.Service<
  DesktopWslServerTree,
  {
    readonly ensure: Effect.Effect<WslServerTreeResult>;
    readonly cleanupLegacy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/wsl/DesktopWslServices/DesktopWslServerTree") {}

export class DesktopWslBackend extends Context.Service<
  DesktopWslBackend,
  {
    readonly reconcile: Effect.Effect<void>;
    readonly lastPreflightError: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/wsl/DesktopWslServices/DesktopWslBackend") {}

export const layerUnavailableWslEnvironment = Layer.succeed(
  DesktopWslEnvironment,
  DesktopWslEnvironment.of({
    isAvailable: Effect.succeed(false),
    recheckAvailability: Effect.succeed(false),
    listDistros: Effect.succeed([]),
    probeDistros: Effect.succeed([]),
    preWarm: Effect.fn("DesktopWslEnvironment.preWarm")(() => Effect.void),
    windowsToWslPath: Effect.fn("DesktopWslEnvironment.windowsToWslPath")(() => Effect.succeedNone),
    getUserHome: Effect.fn("DesktopWslEnvironment.getUserHome")(() => Effect.succeedNone),
    getDistroIp: Effect.fn("DesktopWslEnvironment.getDistroIp")(() => Effect.succeedNone),
    prepareRuntime: Effect.fn("DesktopWslEnvironment.prepareRuntime")(() =>
      Effect.succeed({ ok: false, reason: "WSL is unavailable on this OS." }),
    ),
    pruneRuntimes: Effect.fn("DesktopWslEnvironment.pruneRuntimes")(() => Effect.void),
    probeRuntime: Effect.fn("DesktopWslEnvironment.probeRuntime")(() =>
      Effect.succeed({ ok: false, reason: "WSL is unavailable on this OS." }),
    ),
    ensureNodePty: Effect.fn("DesktopWslEnvironment.ensureNodePty")(() =>
      Effect.succeed({ ok: false, reason: "WSL is unavailable on this OS.", fatal: true }),
    ),
  }),
);

export const layerUnavailableWslServerTree = Layer.succeed(
  DesktopWslServerTree,
  DesktopWslServerTree.of({
    ensure: Effect.succeed({ ok: false, reason: "WSL is unavailable on this OS.", fatal: true }),
    cleanupLegacy: Effect.void,
  }),
);

export const layerUnavailableWslBackend = Layer.succeed(
  DesktopWslBackend,
  DesktopWslBackend.of({
    reconcile: Effect.void,
    lastPreflightError: Effect.succeedNone,
  }),
);
