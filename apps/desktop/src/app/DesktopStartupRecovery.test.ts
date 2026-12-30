import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";

import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import { listen, resolveStartupRecoveryOffer } from "./DesktopStartupRecovery.ts";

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
  ).toEqual({ _tag: "Waiting" });
});

it("points to the releases page when the app cannot install the fix itself", () => {
  const cannot = [
    updateState({ enabled: false, status: "manual", availableVersion: "0.1.4" }),
    updateState({ status: "available", availableVersion: "0.1.4", notAppliedVersion: "0.1.4" }),
    updateState({ status: "error", workFeedProblem: "error" }),
    updateState({ status: "up-to-date", trackMismatch: { buildChannel: "nightly" } }),
  ];
  for (const update of cannot) {
    expect(resolveStartupRecoveryOffer(update, "generic")).toEqual({ _tag: "Releases" });
  }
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
              previousInstallTarget: Effect.undefined,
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
              previousInstallTarget: Effect.undefined,
              getState: Effect.succeed(offered),
              // A release published since the offer: the download fetches it instead.
              download: Effect.succeed({
                accepted: true,
                completed: true,
                state: updateState({ status: "downloaded", downloadedVersion: "0.1.5" }),
              }),
              installPrepared: (version: string) =>
                Deferred.succeed(installed, version).pipe(Effect.as({ accepted: true })),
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

const crashed = {
  _tag: "Failing",
  reason: "Server failed before readiness",
  kind: "generic",
  output: "Failure details",
} as const;

/** The recovery window over a feed that publishes `fix` when the test says so. */
const recoveryHarness = Effect.fn(function* (options?: { readonly notApplied?: string }) {
  const pages = yield* Queue.unbounded<string>();
  const installs = yield* Queue.unbounded<string>();
  const published = yield* Ref.make<string | null>(null);
  const checks = yield* Ref.make(0);
  const updates = yield* SubscriptionRef.make(updateState({ status: "up-to-date" }));
  const state = yield* DesktopState.DesktopState;
  const recovery = {
    isDestroyed: () => false,
    close: () => {},
    loadURL: (url: string) => {
      Queue.offerUnsafe(pages, decodeURIComponent(url));
      return Promise.resolve();
    },
    once: () => {},
    webContents: { setWindowOpenHandler: () => {}, on: () => {} },
  } as unknown as Electron.BrowserWindow;
  const downloads = yield* Ref.make(0);
  let downloading: Effect.Effect<void> = Effect.void;
  let downloadWorks = true;
  let mainOpen = false;
  const main = {
    isDestroyed: () => false,
    isVisible: () => true,
  } as unknown as Electron.BrowserWindow;
  yield* listen.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          appVersion: "0.1.3",
          logDir: "/task/logs",
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Layer.succeed(ElectronApp.ElectronApp, {
          on: () => Effect.void,
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Layer.succeed(ElectronShell.ElectronShell, {} as ElectronShell.ElectronShell["Service"]),
        Layer.succeed(ElectronTheme.ElectronTheme, {
          shouldUseDarkColors: Effect.succeed(false),
        } as ElectronTheme.ElectronTheme["Service"]),
        Layer.succeed(ElectronWindow.ElectronWindow, {
          main: Effect.sync(() => (mainOpen ? Option.some(main) : Option.none())),
          create: () => Effect.succeed(recovery),
          reveal: () => Effect.void,
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
        Layer.succeed(DesktopUpdates.DesktopUpdates, {
          subscribe: SubscriptionRef.get(updates).pipe(
            Effect.map((latest) => ({ latest, changes: SubscriptionRef.changes(updates) })),
          ),
          getState: SubscriptionRef.get(updates),
          previousInstallTarget: Effect.succeed(options?.notApplied),
          check: () =>
            Effect.gen(function* () {
              yield* Ref.update(checks, (count) => count + 1);
              const version = yield* Ref.get(published);
              if (version === null) return;
              yield* SubscriptionRef.set(
                updates,
                updateState({ status: "available", availableVersion: version }),
              );
            }),
          download: Effect.gen(function* () {
            yield* Ref.update(downloads, (count) => count + 1);
            yield* downloading;
            if (!downloadWorks) {
              return {
                accepted: true,
                completed: false,
                state: yield* SubscriptionRef.get(updates),
              };
            }
            const { availableVersion } = yield* SubscriptionRef.get(updates);
            const next = updateState({ status: "downloaded", downloadedVersion: availableVersion });
            yield* SubscriptionRef.set(updates, next);
            return { accepted: true, completed: true, state: next };
          }),
          installPrepared: (version: string) =>
            Queue.offer(installs, version).pipe(Effect.as({ accepted: true })),
        } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
      ),
    ),
  );
  return {
    pages,
    installs,
    checks,
    publish: (version: string) => Ref.set(published, version),
    downloads,
    mainIsOpen: (open: boolean) => {
      mainOpen = open;
    },
    downloadsWork: (works: boolean) => {
      downloadWorks = works;
    },
    whileDownloading: (effect: Effect.Effect<void>) => {
      downloading = effect;
    },
    startup: (value: typeof crashed | { readonly _tag: "Ready" }) =>
      SubscriptionRef.set(state.primaryBackendStartup, value),
  };
});

it.effect("installs a fix by itself when one is published after the crash", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const app = yield* recoveryHarness();
      yield* app.startup(crashed);
      const page = yield* Queue.take(app.pages);
      expect(page).toContain("crashed");
      expect(page).toContain("install automatically");
      yield* TestClock.adjust("30 minutes");
      expect(yield* Ref.get(app.checks)).toBeGreaterThan(1);
      expect(yield* Queue.size(app.installs)).toBe(0);
      yield* app.publish("0.1.4");
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.take(app.installs)).toBe("0.1.4");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("does not restart an app that started while its fix downloaded", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const app = yield* recoveryHarness();
      yield* app.publish("0.1.4");
      const downloaded = yield* Deferred.make<void>();
      app.whileDownloading(
        app
          .startup({ _tag: "Ready" })
          .pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Deferred.succeed(downloaded, undefined)),
          ),
      );
      yield* app.startup(crashed);
      yield* Queue.take(app.pages);
      yield* TestClock.adjust("30 minutes");
      yield* Deferred.await(downloaded);
      expect(yield* Queue.size(app.installs)).toBe(0);
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("says a version that did not apply will not install, and installs the next one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const app = yield* recoveryHarness({ notApplied: "0.1.4" });
      yield* app.publish("0.1.4");
      yield* app.startup(crashed);
      yield* TestClock.adjust("30 minutes");
      expect(yield* Queue.size(app.installs)).toBe(0);
      for (const page of yield* Queue.takeAll(app.pages)) {
        expect(page).toContain("could not install a fix by itself");
      }
      yield* app.publish("0.1.5");
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.take(app.installs)).toBe("0.1.5");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("tries a fix that would not download again after an hour, not at every check", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const app = yield* recoveryHarness();
      app.downloadsWork(false);
      yield* app.publish("0.1.4");
      yield* app.startup(crashed);
      yield* TestClock.adjust("50 minutes");
      expect(yield* Ref.get(app.downloads)).toBe(1);
      app.downloadsWork(true);
      yield* TestClock.adjust("15 minutes");
      expect(yield* Queue.take(app.installs)).toBe("0.1.4");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);

it.effect("does not restart an app that is in use when its server stops", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const app = yield* recoveryHarness();
      yield* app.startup({ _tag: "Ready" });
      yield* TestClock.adjust("1 second");
      yield* app.startup(crashed);
      yield* Queue.take(app.pages);
      // The person opens the window again and works on another machine's threads.
      app.mainIsOpen(true);
      yield* app.publish("0.1.4");
      yield* TestClock.adjust("30 minutes");
      expect(yield* Queue.size(app.installs)).toBe(0);
      app.mainIsOpen(false);
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.take(app.installs)).toBe("0.1.4");
    }),
  ).pipe(Effect.provide(DesktopState.layer)),
);
