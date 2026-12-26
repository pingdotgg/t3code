import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import type {
  DesktopBridge,
  DesktopCliCommandState,
  DesktopServerExposureMode,
  DesktopServerExposureState,
  DesktopUpdateActionResult,
  DesktopUpdateChannel,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
  DesktopWslState,
  PickedThemeFile,
  PickFolderOptions,
} from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { DesktopBridgeRef } from "../lib/desktop.ts";

export class DesktopHostUnavailableError extends Schema.TaggedError<DesktopHostUnavailableError>()(
  "DesktopHostUnavailableError",
  { operation: Schema.String },
) {
  override get message(): string {
    return `The desktop app is needed to ${this.operation}.`;
  }
}

export class DesktopHostCallError extends Schema.TaggedError<DesktopHostCallError>()(
  "DesktopHostCallError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The desktop app could not ${this.operation}.`;
  }
}

export type DesktopHostError = DesktopHostUnavailableError | DesktopHostCallError;

export interface DesktopNetworkAccess {
  readonly exposure: DesktopServerExposureState;
  readonly endpoints: ReadonlyArray<AdvertisedEndpoint>;
}

type Call<A> = Effect.Effect<A, DesktopHostError>;

/**
 * The Electron preload bridge as Effects, for the desktop-only rows and controls: app updates,
 * the `t3` command, network exposure, the WSL backend and native pickers. Without the bridge
 * every call fails with DesktopHostUnavailableError and the update state is empty.
 */
export class DesktopHost extends Context.Service<
  DesktopHost,
  {
    /** The updater's state, current first, then every change; empty without the bridge. */
    readonly updateState: Stream.Stream<DesktopUpdateState>;
    /** `runningAppVersionOf` the updater's state, read once; the build's own if that fails. */
    readonly runningAppVersion: Effect.Effect<string | undefined>;
    readonly checkForUpdate: Call<DesktopUpdateCheckResult>;
    readonly downloadUpdate: Call<DesktopUpdateActionResult>;
    /**
     * Installs the downloaded build. macOS can refuse the restart after the bridge accepts it;
     * the desktop reports that as a later "install" error, which this waits for. Success quits
     * the app, so it never returns then.
     */
    readonly installUpdate: (expectedVersion?: string) => Call<DesktopUpdateActionResult>;
    /** `minimumVersion` is a track switch's checked release; nothing older is offered after. */
    readonly setUpdateChannel: (
      channel: DesktopUpdateChannel,
      minimumVersion?: string,
    ) => Call<DesktopUpdateState>;
    /** How many local backends this app runs, and whether its Local environment is on. */
    readonly localBackends: Call<{ readonly count: number; readonly enabled: boolean }>;
    readonly openExternal: (url: string) => Call<boolean>;
    /**
     * Opens a provider's sign-in page in the system browser and catches its redirect on this
     * computer, returning the callback URL the provider's flow completes with.
     */
    readonly receiveProviderAuthCallback: (authorizationUrl: string) => Call<string>;
    /** Stops catching the redirect for a sign-in page this client no longer waits on. */
    readonly cancelProviderAuthCallback: (authorizationUrl: string) => Call<void>;
    readonly cliCommand: {
      readonly getState: Call<DesktopCliCommandState>;
      readonly install: Call<DesktopCliCommandState>;
      readonly uninstall: Call<DesktopCliCommandState>;
      readonly addToPath: Call<DesktopCliCommandState>;
    };
    readonly networkAccess: Call<DesktopNetworkAccess>;
    readonly setServerExposureMode: (
      mode: DesktopServerExposureMode,
    ) => Call<DesktopServerExposureState>;
    readonly setTailscaleServe: (input: {
      readonly enabled: boolean;
      readonly port?: number;
    }) => Call<DesktopServerExposureState>;
    /** Windows only: the WSL backend this app can run beside, or instead of, its own. */
    readonly wsl: {
      readonly getState: Call<DesktopWslState>;
      readonly setBackendEnabled: (enabled: boolean) => Call<DesktopWslState>;
      readonly setDistro: (distro: string | null) => Call<DesktopWslState>;
      readonly setOnly: (enabled: boolean) => Call<DesktopWslState>;
    };
    readonly pickFolder: (options?: PickFolderOptions) => Call<string | null>;
    readonly pickProjectFavicon: (initialPath?: string) => Call<string | null>;
    readonly pickThemeFiles: Call<ReadonlyArray<PickedThemeFile> | null>;
  }
>()("@t3tools/web-effect/services/DesktopHost") {}

const BUILD_VERSION = import.meta.env.APP_VERSION as string | undefined;

/** The installed app's version. Under a custom frontend the build's version is only that frontend's. */
export const runningAppVersionOf = (
  state: Pick<DesktopUpdateState, "currentVersion"> | null | undefined,
): string | undefined => state?.currentVersion ?? BUILD_VERSION;

const makeFor = (bridge: DesktopBridge | undefined) => {
  const call = <A>(operation: string, run: (bridge: DesktopBridge) => Promise<A> | A): Call<A> =>
    bridge === undefined
      ? Effect.fail(new DesktopHostUnavailableError({ operation }))
      : Effect.tryPromise({
          try: async () => run(bridge),
          catch: (cause) => new DesktopHostCallError({ operation, cause }),
        });

  const updateState: Stream.Stream<DesktopUpdateState> =
    bridge === undefined
      ? Stream.empty
      : Stream.callback<DesktopUpdateState>((queue) =>
          Effect.gen(function* () {
            let pushed = false;
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                bridge.onUpdateState((state) => {
                  pushed = true;
                  Queue.offerUnsafe(queue, state);
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            );
            const initial = yield* call("read the update state", (b) => b.getUpdateState()).pipe(
              Effect.retry({ times: 2 }),
              Effect.tapError((error) => Effect.logError(error.message, { error })),
              Effect.orElseSucceed(() => null),
            );
            // A pushed state is newer than the initial read that raced it.
            if (!pushed && initial !== null) Queue.offerUnsafe(queue, initial);
            return yield* Effect.never;
          }),
        );

  const installUpdate = (expectedVersion?: string): Call<DesktopUpdateActionResult> =>
    bridge === undefined
      ? Effect.fail(new DesktopHostUnavailableError({ operation: "install the update" }))
      : Effect.gen(function* () {
          const failure = yield* Deferred.make<DesktopUpdateState>();
          let awaiting = false;
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              bridge.onUpdateState((state) => {
                if (awaiting && state.errorContext === "install") {
                  Deferred.doneUnsafe(failure, Effect.succeed(state));
                }
              }),
            ),
            (unsubscribe) => Effect.sync(unsubscribe),
          );
          const result = yield* call("install the update", (b) => b.installUpdate(expectedVersion));
          if (!result.accepted || result.completed || updateActionError(result) !== null) {
            return result;
          }
          awaiting = true;
          return { ...result, state: yield* Deferred.await(failure) };
        }).pipe(Effect.scoped);

  return DesktopHost.of({
    updateState,
    runningAppVersion: call("read the update state", (b) => b.getUpdateState()).pipe(
      Effect.map(runningAppVersionOf),
      Effect.orElseSucceed(() => BUILD_VERSION),
    ),
    checkForUpdate: call("check for updates", (b) => b.checkForUpdate()),
    downloadUpdate: call("download the update", (b) => b.downloadUpdate()),
    installUpdate,
    setUpdateChannel: Effect.fn("DesktopHost.setUpdateChannel")(function* (
      channel: DesktopUpdateChannel,
      minimumVersion?: string,
    ) {
      return yield* call("change the update track", (b) =>
        b.setUpdateChannel(channel, minimumVersion),
      );
    }),
    localBackends: call("read the local backends", (b) => ({
      count: b.getLocalEnvironmentBootstraps().length,
      enabled: b.getLocalEnvironmentEnabled(),
    })),
    openExternal: Effect.fn("DesktopHost.openExternal")(function* (url: string) {
      return yield* call("open the link", (b) => b.openExternal(url));
    }),
    receiveProviderAuthCallback: Effect.fn("DesktopHost.receiveProviderAuthCallback")(function* (
      authorizationUrl: string,
    ) {
      return yield* call("finish signing in", (b) =>
        b.receiveProviderAuthCallback(authorizationUrl),
      );
    }),
    cancelProviderAuthCallback: Effect.fn("DesktopHost.cancelProviderAuthCallback")(function* (
      authorizationUrl: string,
    ) {
      return yield* call("cancel signing in", (b) =>
        b.cancelProviderAuthCallback(authorizationUrl),
      );
    }),
    cliCommand: {
      getState: call("read the t3 command", (b) => b.cliCommand.getState()),
      install: call("install t3", (b) => b.cliCommand.install()),
      uninstall: call("remove t3", (b) => b.cliCommand.uninstall()),
      addToPath: call("add t3 to PATH", (b) => b.cliCommand.addToPath()),
    },
    networkAccess: call("read network access", async (b) => {
      const [exposure, endpoints] = await Promise.all([
        b.getServerExposureState(),
        b.getAdvertisedEndpoints(),
      ]);
      return { exposure, endpoints };
    }),
    setServerExposureMode: Effect.fn("DesktopHost.setServerExposureMode")(function* (
      mode: DesktopServerExposureMode,
    ) {
      return yield* call("change network access", (b) => b.setServerExposureMode(mode));
    }),
    setTailscaleServe: Effect.fn("DesktopHost.setTailscaleServe")(function* (input: {
      readonly enabled: boolean;
      readonly port?: number;
    }) {
      return yield* call("change Tailscale HTTPS", (b) => b.setTailscaleServeEnabled(input));
    }),
    wsl: {
      getState: call("read the WSL backend", (b) => b.getWslState()),
      setBackendEnabled: Effect.fn("DesktopHost.wsl.setBackendEnabled")(function* (
        enabled: boolean,
      ) {
        return yield* call("change the WSL backend", (b) => b.setWslBackendEnabled(enabled));
      }),
      setDistro: Effect.fn("DesktopHost.wsl.setDistro")(function* (distro: string | null) {
        return yield* call("change the WSL distro", (b) => b.setWslDistro(distro));
      }),
      setOnly: Effect.fn("DesktopHost.wsl.setOnly")(function* (enabled: boolean) {
        return yield* call("change WSL only", (b) => b.setWslOnly(enabled));
      }),
    },
    pickFolder: Effect.fn("DesktopHost.pickFolder")(function* (options?: PickFolderOptions) {
      return yield* call("choose a folder", (b) => b.pickFolder(options));
    }),
    pickProjectFavicon: Effect.fn("DesktopHost.pickProjectFavicon")(function* (
      initialPath?: string,
    ) {
      return yield* call("choose an icon file", (b) => b.pickProjectFavicon(initialPath));
    }),
    pickThemeFiles: call("choose theme files", (b) => b.pickThemeFiles()),
  });
};

/** The bridge's own failure text for an accepted action that did not finish, or null. */
export function updateActionError(result: DesktopUpdateActionResult): string | null {
  if (!result.accepted || result.completed) return null;
  const message = result.state.message?.trim() ?? "";
  return message.length > 0 ? message : null;
}

export const layer = Layer.effect(
  DesktopHost,
  Effect.gen(function* () {
    return makeFor(yield* DesktopBridgeRef);
  }),
);

/** For tests: a fake bridge, or none for the browser build. */
export const layerFor = (bridge: DesktopBridge | undefined) =>
  Layer.sync(DesktopHost, () => makeFor(bridge));

export const layerUnavailable = layerFor(undefined);
