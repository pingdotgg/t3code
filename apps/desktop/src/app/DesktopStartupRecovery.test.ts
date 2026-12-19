import type { DesktopUpdateState } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import {
  listen,
  resolveStartupRecoveryOffer,
  resolveStartupRecoveryReleasesUrl,
} from "./DesktopStartupRecovery.ts";

it.each([
  [
    "provider: github\nowner: Saikrishna1876\nrepo: t3code\n",
    "https://github.com/Saikrishna1876/t3code/releases",
  ],
  [
    "provider: github\nowner: another-owner\nrepo: custom-builds\n",
    "https://github.com/another-owner/custom-builds/releases",
  ],
  [
    "provider: 'github'\nowner: \"pingdotgg\"\nrepo: 't3code'\n",
    "https://github.com/pingdotgg/t3code/releases",
  ],
  ["", "https://github.com/Saikrishna1876/t3code/releases"],
  [
    "provider: generic\nurl: https://example.com\n",
    "https://github.com/Saikrishna1876/t3code/releases",
  ],
  [
    "provider: github\nowner: ../wrong\nrepo: t3code\n",
    "https://github.com/Saikrishna1876/t3code/releases",
  ],
] as const)("uses the packaged update repository from %j", (config, expected) => {
  expect(resolveStartupRecoveryReleasesUrl(config)).toBe(expected);
});

const updateState = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "0.1.3",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "latest",
  ),
  enabled: true,
  ...patch,
});

it("does not offer a downgrade after a startup failure", () => {
  expect(
    resolveStartupRecoveryOffer(
      updateState({ status: "downloaded", downloadedVersion: "0.1.2" }),
      "generic",
    ),
  ).toEqual({ _tag: "Releases" });
});

it.effect.each([false, true])("shows a refusal after a crash (started: %s)", (started) =>
  Effect.scoped(
    Effect.gen(function* () {
      const checked = yield* Deferred.make<void>();
      const mainSeen = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const loaded = yield* Queue.unbounded<string>();
      const main = {
        isDestroyed: () => false,
        isVisible: () => true,
      } as unknown as Electron.BrowserWindow;
      const recovery = {
        isDestroyed: () => false,
        close: () => Deferred.doneUnsafe(closed, Effect.void),
        loadURL: (url: string) => {
          Queue.offerUnsafe(loaded, decodeURIComponent(url));
          return Promise.resolve();
        },
        once: () => {},
        webContents: { setWindowOpenHandler: () => {}, on: () => {} },
      } as unknown as Electron.BrowserWindow;
      const state = yield* DesktopState.DesktopState;
      if (started) yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({ readFileString: () => Effect.succeed("") }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Deferred.succeed(mainSeen, undefined).pipe(Effect.as(Option.some(main))),
              create: () => Effect.succeed(recovery),
              reveal: () => Effect.void,
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({
                latest: updateState({ status: "up-to-date" }),
                changes: Stream.empty,
              }),
              check: () => Deferred.succeed(checked, undefined),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      if (started) yield* Deferred.await(mainSeen);
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "generic",
        output: "Failure details",
      });
      yield* Deferred.await(checked);
      if (!started) expect(yield* Queue.take(loaded)).toContain("Failure details");
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server refused startup",
        kind: "incompatible-database",
        output: "Conflicting migration",
      });
      const html = yield* Queue.take(loaded);
      expect(html).toContain("Conflicting migration");
      expect(html).not.toContain("tries again");
      yield* SubscriptionRef.set(state.primaryBackendStartup, { _tag: "Ready" });
      yield* Deferred.await(closed);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("installs the build the update action downloaded, not the one it offered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const installed = yield* Deferred.make<string>();
      const shown = yield* Deferred.make<void>();
      let navigate: ((event: { preventDefault: () => void }, url: string) => void) | undefined;
      const recovery = {
        isDestroyed: () => false,
        loadURL: () => Promise.resolve(),
        once: () => {},
        webContents: {
          setWindowOpenHandler: () => {},
          on: (_event: string, listener: typeof navigate) => {
            navigate = listener;
            Deferred.doneUnsafe(shown, Effect.void);
          },
        },
      } as unknown as Electron.BrowserWindow;
      const offered = updateState({ status: "available", availableVersion: "0.1.4" });
      const state = yield* DesktopState.DesktopState;
      yield* listen.pipe(
        Effect.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({ readFileString: () => Effect.succeed("") }),
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              appVersion: "0.1.3",
              logDir: "/task/logs",
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.succeed(ElectronApp.ElectronApp, {
              on: () => Effect.void,
            } as unknown as ElectronApp.ElectronApp["Service"]),
            Layer.succeed(
              ElectronShell.ElectronShell,
              {} as ElectronShell.ElectronShell["Service"],
            ),
            Layer.succeed(ElectronTheme.ElectronTheme, {
              shouldUseDarkColors: Effect.succeed(false),
            } as ElectronTheme.ElectronTheme["Service"]),
            Layer.succeed(ElectronWindow.ElectronWindow, {
              main: Effect.succeedNone,
              create: () => Effect.succeed(recovery),
            } as unknown as ElectronWindow.ElectronWindow["Service"]),
            Layer.succeed(DesktopUpdates.DesktopUpdates, {
              subscribe: Effect.succeed({ latest: offered, changes: Stream.empty }),
              check: () => Effect.void,
              getState: Effect.succeed(offered),
              // A release published since the offer: the download fetches it instead.
              download: Effect.succeed({
                accepted: true,
                completed: true,
                state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
              }),
              installPrepared: (version: string) => Deferred.succeed(installed, version),
            } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
          ),
        ),
      );
      yield* SubscriptionRef.set(state.primaryBackendStartup, {
        _tag: "Failing",
        reason: "Server failed before readiness",
        kind: "incompatible-database",
        output: "Failure details",
      });
      yield* Deferred.await(shown);
      navigate!({ preventDefault: () => {} }, "https://startup-recovery.invalid/update");
      expect(yield* Deferred.await(installed)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
