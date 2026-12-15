import { assert, describe, it } from "@effect/vitest";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE, DesktopUpdateStateSchema } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  makeQuietRelaunchController,
  scheduleChecksOnUpdateChanges,
} from "./QuietRelaunchObserver.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

const encodeUpdateState = Schema.encodeEffect(DesktopUpdateStateSchema);

// Subscribes before emitting, so the state the emit publishes is the one awaited, not a scheduler yield.
const nextPublishedState = (emit: () => void) =>
  Effect.gen(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    const { changes } = yield* updates.subscribe;
    const published = yield* Stream.runHead(changes).pipe(Effect.forkChild);
    emit();
    yield* Fiber.join(published);
    return yield* updates.getState;
  });

describe("DesktopUpdates", () => {
  it.effect("updates Linux .deb installs and leaves other non-AppImage installs off", () =>
    Effect.gen(function* () {
      const linuxState = (packageType: string | undefined) =>
        Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const desktopState = yield* DesktopState.DesktopState;
            yield* updates.configure;
            return {
              state: yield* updates.getState,
              canInstallUpdates: yield* Ref.get(desktopState.canInstallUpdates),
            };
          }),
        ).pipe(Effect.provide(makeHarness({ platform: "linux", packageType }).layer));

      const deb = yield* linuxState("deb\n");
      assert.equal(deb.state.status, "idle");
      assert.isTrue(deb.canInstallUpdates);

      const unmarked = yield* linuxState(undefined);
      assert.equal(unmarked.state.status, "disabled");
      assert.isFalse(unmarked.canInstallUpdates);
    }),
  );

  it.effect("checks an extracted AppImage without allowing a local or remote install", () => {
    const harness = makeHarness({
      platform: "linux",
      extractedAppImage: true,
      beforeSetUpdateChannel: Effect.void,
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const desktop = yield* DesktopState.DesktopState;
        assert.isFalse(yield* Ref.get(desktop.canInstallUpdates));
        assert.isTrue((yield* updates.check("menu")).checked);
        const offer = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4" }),
        );
        assert.equal(offer.status, "manual");
        assert.equal(offer.availableVersion, "1.2.4");
        assert.isFalse(offer.enabled);
        assert.isFalse((yield* updates.download).accepted);
        assert.isFalse((yield* updates.install).accepted);
        assert.equal(harness.downloadCount(), 0);
        assert.equal(harness.quitAndInstalls(), 0);
        const withdrawn = yield* nextPublishedState(() => harness.emit("update-not-available", {}));
        assert.equal(withdrawn.status, "up-to-date");
        assert.isNull(withdrawn.availableVersion);

        // A manual install only saves the track. There is no guarded reinstall or release floor.
        yield* updates.setChannel("nightly");
        const nightly = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-nightly.20261213.1" }),
        );
        assert.equal(nightly.status, "manual");
        assert.equal(nightly.channel, "nightly");
        assert.isFalse(harness.checkAllowedDowngrade.at(-1));
        const none = yield* nextPublishedState(() => harness.emit("update-not-available", {}));
        assert.equal(none.status, "up-to-date");
      }),
    ).pipe(Effect.provide(harness.layer));
  });

  it.effect("re-checks an offered update without announcing it again", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        const offeredStates = harness.sentStates.length;

        yield* updates.check("poll");
        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, offeredStates);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        const downloadedStates = harness.sentStates.length;

        const result = yield* updates.check("poll");
        assert.isTrue(result.checked);

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.sentStates.length, downloadedStates);

        const unchangedState = yield* updates.getState;
        assert.equal(unchangedState.status, "downloaded");
        assert.equal(unchangedState.downloadedVersion, "1.2.4");
        assert.deepEqual(unchangedState.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(unchangedState.omittedReleaseCount, 0);

        const nextResult = yield* updates.check("poll");
        assert.isTrue(nextResult.checked);

        harness.emit("update-available", { version: "1.2.5" });
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.5");
        assert.isNull(state.downloadedVersion);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("preserves a queued installer when the feed has no update", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.check("poll");
        harness.emit("update-not-available");
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "downloaded");
        assert.equal(state.availableVersion, "1.2.4");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.deepEqual(state.releaseNotes, [
          { version: "1.2.4", items: ["fix: queued update"], totalItems: 1 },
        ]);
        assert.equal(state.omittedReleaseCount, 0);
        assert.equal(state.downloadPercent, 100);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("downloads on startup and refreshes in the background without installing", () => {
    let version = "1.2.4";
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version })),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");

        yield* TestClock.adjust("59 minutes");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("1 minute");
        assert.equal(harness.checkCount(), 2);
        assert.equal(harness.downloadCount(), 1);

        version = "1.2.5";
        harness.emit("resume");
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 3);
        assert.equal(harness.downloadCount(), 2);
        assert.equal((yield* updates.getState).downloadedVersion, version);
        assert.deepEqual(harness.installSteps, []);

        version = "1.2.6";
        assert.isTrue((yield* updates.install).accepted);
        assert.equal(harness.checkCount(), 3);
        assert.equal(harness.downloadCount(), 2);
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps an offered update and retries once when a poll fails", () => {
    let online = true;
    const harness = makeHarness({
      checkForUpdates: Effect.suspend(() =>
        online
          ? Effect.void
          : Effect.fail(
              new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
                channel: null,
                cause: new Error("net::ERR_INTERNET_DISCONNECTED"),
              }),
            ),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-available", {
          version: "1.2.4",
          releaseNotes: "## What's changed\n- fix: queued update",
        });
        yield* flushCallbacks;

        online = false;
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.availableVersion, "1.2.4");
        assert.isNull(state.message);
        assert.lengthOf(state.releaseNotes, 1);

        online = true;
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.checkCount(), 2);
        assert.equal(harness.downloadCount(), 1);
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.checkCount(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each([
    { action: "download", offer: "update-available", found: "1.2.5", accepted: true },
    { action: "install", offer: "update-downloaded", found: "1.2.5", accepted: false },
  ] as const)(
    "a $action waiting out a refresh check acts on what it found ($found)",
    ({ action, offer, found, accepted }) =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        const harness = makeHarness({
          checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseCheck)),
            // electron-updater emits the check's outcome before its promise resolves.
            Effect.andThen(
              Effect.sync(() => {
                if (found !== null) harness.emit("update-available", { version: found });
              }),
            ),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            harness.emit(offer, { version: "1.2.4" });
            yield* flushCallbacks;

            const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
            yield* Deferred.await(checkStarted);
            const actionFiber = yield* updates[action].pipe(Effect.forkScoped);
            yield* flushCallbacks;

            yield* Deferred.succeed(releaseCheck, undefined);
            assert.isTrue((yield* Fiber.join(checkFiber)).checked);
            assert.equal((yield* Fiber.join(actionFiber)).accepted, accepted);
            const state = yield* updates.getState;
            assert.equal(state.availableVersion, found ?? "1.2.4");
            if (action === "download") assert.equal(state.status, "downloading");
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect("preserves a queued installer after a background updater error", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-not-available")),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        harness.emit("error", new Error("background updater failure"));
        yield* flushCallbacks;

        const state = yield* updates.getState;
        assert.equal(state.status, "error");
        assert.equal(state.downloadedVersion, "1.2.4");
        assert.isNull(state.errorContext);

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isNull(result.state.message);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("logs the redacted cause of a rejected update check", () => {
    const cause = Object.assign(
      new Error("request failed for https://user:secret@example.com/update?token=secret"),
      { code: "ERR_UPDATER_LATEST_VERSION_NOT_FOUND" },
    );
    const updaterError = new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
      channel: null,
      cause,
    });
    const harness = makeHarness({ checkForUpdates: Effect.fail(updaterError) });
    const loggedAnnotations: Array<Record<string, unknown>> = [];
    const logger = Logger.make(({ fiber }) => {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      if (annotations.errorTag === "ElectronUpdaterCheckForUpdatesError") {
        loggedAnnotations.push(annotations);
      }
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* updates.check("manual");

        const state = yield* updates.getState;
        const loggedAnnotation = loggedAnnotations.at(-1);
        assert.isDefined(loggedAnnotation);
        assert.equal(loggedAnnotation.errorTag, "ElectronUpdaterCheckForUpdatesError");
        assert.isNull(loggedAnnotation.channel);
        assert.equal(
          loggedAnnotation.cause,
          "Error [ERR_UPDATER_LATEST_VERSION_NOT_FOUND]: request failed for [redacted URL]",
        );
        assert.notProperty(loggedAnnotation, "error");
        assert.notInclude(Object.values(loggedAnnotation).map(String).join(" "), "secret");
        assert.equal(
          state.message,
          "Electron updater failed to check for updates on channel default.",
        );
        assert.notInclude(state.message ?? "", "secret");
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          TestClock.layer(),
          harness.layer,
          Logger.layer([logger], { mergeWithExisting: false }),
        ),
      ),
    );
  });

  it.effect("downloads the newest release published since the last check", () => {
    // electron-updater downloads the release its last checkForUpdates found.
    let published = "1.2.4";
    let lastChecked: string | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => {
        lastChecked = published;
        harness.emit("update-available", { version: published });
      }),
      downloadUpdate: Effect.sync(() => {
        harness.emit("update-downloaded", { version: lastChecked });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.4");

        published = "1.2.5";
        const result = yield* updates.download;
        yield* flushCallbacks;
        assert.isTrue(result.completed);
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.5");
        const checks = harness.checkCount();
        yield* TestClock.adjust("5 seconds");
        assert.isTrue((yield* updates.install).accepted);
        assert.equal(harness.checkCount(), checks);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("installs the retained download when a stale feed offers an older release", () => {
    let published: string | null = "1.2.5";
    let installedVersion: string | null | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
      quitAndInstall: Effect.sync(() => {
        installedVersion = harness.sentStates.at(-1)?.downloadedVersion;
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;

        published = "1.2.4";
        yield* TestClock.adjust("2 minutes");
        const checks = harness.checkCount();
        const result = yield* updates.installPrepared("1.2.5");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 1);
        assert.equal(harness.checkCount(), checks);
        assert.equal(installedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("a quiet install re-downloads a missing archive outside the server lease", () =>
    Effect.gen(function* () {
      const downloadedFile = "/cache/pending/T3-Code-1.2.4-arm64.zip";
      const releaseDownload = yield* Deferred.make<void>();
      const rearmed = yield* Deferred.make<void>();
      const installed = yield* Deferred.make<void>();
      let onSettle = () => {};
      const harness = makeHarness({
        quitAndInstall: Deferred.succeed(installed, undefined).pipe(Effect.asVoid),
        checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
        downloadUpdate: Effect.suspend(() =>
          harness.downloadCount() > 1 ? Deferred.await(releaseDownload) : Effect.void,
        ).pipe(
          Effect.andThen(
            Effect.sync(() => {
              harness.deletedFiles.delete(downloadedFile);
              harness.emit("update-downloaded", { version: "1.2.4", downloadedFile });
            }),
          ),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* updates.check("poll");
          yield* updates.download;
          yield* flushCallbacks;
          harness.deletedFiles.add(downloadedFile);
          // A one-time request in Notify only mode still gets its version downloaded again.
          yield* updates.armQuietRelaunch;
          let releases = 0;

          const controller = yield* makeQuietRelaunchController({
            settleDelay: () => {
              onSettle();
              return Duration.seconds(60);
            },
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Effect.succeed(0),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: updates.getAutomationMode,
            getDownloadedVersion: updates.getState.pipe(
              Effect.map((state) =>
                state.status === "downloaded" ? state.downloadedVersion : null,
              ),
            ),
            isManualArmed: updates.isQuietRelaunchArmed,
            probeServer: (requestId) =>
              Effect.succeedSome({
                version: 1 as const,
                type: "quietRestartProbeResult" as const,
                requestId,
                admitted: true,
                blockers: [],
              }),
            releaseServerLease: () =>
              Effect.sync(() => {
                releases += 1;
              }),
            executeQuietInstall: (expectedVersion) =>
              updates
                .installQuiet({ expectedVersion, isStillOccluded: Effect.succeed(true) })
                .pipe(Effect.map((result) => result.accepted && !result.failed)),
            publishStatus: updates.setQuietRelaunchStatus,
          });
          yield* scheduleChecksOnUpdateChanges(updates, controller.scheduleCheck).pipe(
            Effect.forkScoped,
          );
          yield* flushCallbacks;

          yield* controller.scheduleCheck;
          yield* TestClock.adjust("60 seconds");
          yield* flushCallbacks;
          const releasesWhileDownloading = releases;
          const downloadsStarted = harness.downloadCount();
          yield* TestClock.adjust("30 seconds");
          const downloadsAfterRechecks = harness.downloadCount();
          onSettle = () => Deferred.doneUnsafe(rearmed, Exit.void);
          yield* Deferred.succeed(releaseDownload, undefined);
          assert.equal(releasesWhileDownloading, 1);
          assert.equal(downloadsStarted, 2);
          assert.equal(downloadsAfterRechecks, 2);
          assert.equal(harness.quitAndInstalls(), 0);

          // The finished download re-arms the request and the next check installs it.
          yield* Deferred.await(rearmed);
          yield* TestClock.adjust("60 seconds");
          // The test clock can end the settle while the download still holds the updater; the
          // refused install then retries through the fast recheck.
          yield* TestClock.adjust("65 seconds");
          yield* Deferred.await(installed);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("refuses a quiet install at once while a check runs; a manual install waits", () =>
    Effect.gen(function* () {
      const checkStarted = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const harness = makeHarness({
        checkForUpdates: Deferred.succeed(checkStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheck)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;
          yield* updates.armQuietRelaunch;

          const checkFiber = yield* updates.check("poll").pipe(Effect.forkScoped);
          yield* Deferred.await(checkStarted);

          // A quiet install holds the server's restart lease, so it must not wait for the check.
          let quietSettled = false;
          const quietFiber = yield* updates
            .installQuiet({ expectedVersion: "1.2.4", isStillOccluded: Effect.succeed(true) })
            .pipe(Effect.ensuring(Effect.sync(() => (quietSettled = true))), Effect.forkScoped);
          yield* flushCallbacks;
          assert.isTrue(quietSettled);
          const quiet = yield* Fiber.join(quietFiber);
          assert.isFalse(quiet.accepted);
          assert.isFalse(quiet.failed);
          assert.isFalse(yield* Ref.get(desktopState.quitting));

          let manualSettled = false;
          const manualFiber = yield* updates.install.pipe(
            Effect.ensuring(Effect.sync(() => (manualSettled = true))),
            Effect.forkScoped,
          );
          yield* flushCallbacks;
          assert.isFalse(manualSettled);
          assert.equal(harness.quitAndInstalls(), 0);

          yield* Deferred.succeed(releaseCheck, undefined);
          assert.isTrue((yield* Fiber.join(checkFiber)).checked);
          assert.isTrue((yield* Fiber.join(manualFiber)).accepted);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );
  it.effect("requires fresh confirmation when cache recovery downloads another release", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.5" })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
    });
    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* nextPublishedState(() =>
          harness.emit("update-downloaded", { version: "1.2.4", downloadedFile: "/cache/update" }),
        );
        harness.deletedFiles.add("/cache/update");
        const result = yield* updates.installPrepared("1.2.4");
        assert.equal(result.state.downloadedVersion, "1.2.5");
        assert.isFalse(result.accepted);
        assert.equal(harness.quitAndInstalls(), 0);
        assert.isTrue((yield* updates.installPrepared("1.2.5")).accepted);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores download state and permits retry after interruption", () =>
    Effect.gen(function* () {
      const actionStarted = yield* Deferred.make<void>();
      let disableDifferentialCalls = 0;
      const harness = makeHarness({
        setDisableDifferentialDownload: Effect.suspend(() => {
          disableDifferentialCalls += 1;
          if (disableDifferentialCalls === 1) {
            return Effect.void;
          }
          if (disableDifferentialCalls === 2) {
            return Deferred.succeed(actionStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          return Effect.void;
        }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;

          const downloadFiber = yield* updates.download.pipe(Effect.forkScoped);
          yield* Deferred.await(actionStarted);
          yield* Fiber.interrupt(downloadFiber);

          const interruptedState = yield* updates.getState;
          assert.equal(interruptedState.status, "available");
          assert.isNull(interruptedState.message);

          const retry = yield* updates.download;
          assert.isTrue(retry.accepted);
          assert.isTrue(retry.completed);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    }),
  );

  it.effect("marks the backend stop for an install as an update restart", () => {
    let markersAtStop: ReadonlyArray<string> = [];
    let inProgressAtStop: string | undefined;
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        markersAtStop = [...harness.updateRestartMarkers];
        inProgressAtStop = harness.updateInProgressMarker();
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.deepEqual(markersAtStop, [
          environment.path.join(environment.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE),
        ]);
        // SSH launchers wait on this until the replacement backend publishes its runtime.
        assert.deepEqual(JSON.parse(inProgressAtStop ?? "null"), {
          startedAt: 1_000,
          expiresAt: 61_000,
        });
        assert.isDefined(harness.updateInProgressMarker());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("flags an install that did not apply and keeps the flag through checks", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        assert.isDefined(harness.previousInstallRecord());

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        const state = yield* updates.getState;
        assert.equal(state.status, "available");
        assert.equal(state.notAppliedVersion, "1.2.4");
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.downloadCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #52086 a launch while the Windows installer was still running flagged a failure
  it.effect("waits for a recent install to finish before flagging it as not applied", () => {
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
      installRecord: JSON.stringify({
        fromVersion: "1.2.3",
        targetVersion: "1.2.4",
        startedAt: 1_000,
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(31_000);
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isDefined(harness.previousInstallRecord());

        yield* TestClock.adjust("5 minutes");
        assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        assert.equal(harness.downloadCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  // regression: #19291 an install that did apply was still flagged as not applied
  it.effect("does not flag an install that applied", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.2", targetVersion: "1.2.3" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.isUndefined((yield* updates.getState).notAppliedVersion);
        assert.isUndefined(harness.previousInstallRecord());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect.each(["staged", "failed", "error event"] as const)(
    "overlaps native preparation with backend stop and waits before committing or recovering (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const stopping = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const staged = yield* Deferred.make<void>();
        const harness = makeHarness({
          stopBackend: Deferred.succeed(stopping, undefined).pipe(
            Effect.andThen(Deferred.await(stopped)),
          ),
          prepareInstall: Effect.gen(function* () {
            yield* Deferred.await(stopping);
            const cause = new Error("Squirrel rejected the archive");
            if (outcome === "failed") harness.emit("error", cause);
            yield* Deferred.succeed(staged, undefined);
            if (outcome === "failed") {
              return yield* new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
                channel: "latest",
                isSilent: true,
                isForceRunAfter: true,
                cause,
              });
            }
          }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            yield* nextPublishedState(() =>
              harness.emit("update-downloaded", { version: "1.2.4" }),
            );
            const installing = yield* updates.install.pipe(Effect.forkChild);
            yield* Deferred.await(staged);
            if (outcome === "error event") harness.emit("error", new Error("Installer failed"));
            assert.notInclude(harness.installSteps, "startBackend");
            assert.equal(harness.quitAndInstalls(), 0);
            yield* Deferred.succeed(stopped, undefined);
            yield* Fiber.join(installing);
            if (outcome !== "staged") {
              assert.deepEqual(harness.installSteps, ["closeSshTunnels", "startBackend"]);
              assert.equal((yield* updates.getState).errorContext, "install");
              assert.isUndefined(harness.updateInProgressMarker());
            } else {
              assert.equal(harness.quitAndInstalls(), 1);
            }
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

  it.effect("keeps windows and restarts backends when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const result = yield* updates.install;
        assert.isTrue(result.accepted);
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, [
          "closeSshTunnels",
          "quitAndInstall",
          "startBackend",
        ]);
        assert.equal(harness.updateRestartMarkers.size, 0);
        assert.isUndefined(harness.updateInProgressMarker());
        assert.equal(harness.installRecords.size, 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("restores only desired-running instances after an installer error event", () => {
    const starts: string[] = [];
    const stops: string[] = [];
    const makeInstance = (id: DesktopBackendPool.BackendInstanceId, initiallyRunning: boolean) => {
      let desiredRunning = initiallyRunning;
      return {
        id,
        label: Effect.succeed(id),
        currentConfig: Effect.succeedNone,
        start: Effect.sync(() => {
          starts.push(id);
          desiredRunning = true;
        }),
        stop: () =>
          Effect.sync(() => {
            stops.push(id);
            desiredRunning = false;
          }),
        snapshot: Effect.sync(() => ({
          desiredRunning,
          ready: false,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        })),
        waitForReady: () => Effect.succeed(true),
      } satisfies DesktopBackendPool.DesktopBackendInstance;
    };
    const primary = makeInstance(DesktopBackendPool.PRIMARY_INSTANCE_ID, false);
    const wsl = makeInstance(DesktopBackendPool.BackendInstanceId("wsl:default"), true);
    const harness = makeHarness({ backendInstances: [primary, wsl] });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.sameMembers(stops, [primary.id, wsl.id]);
        assert.isFalse((yield* wsl.snapshot).desiredRunning);
        const { changes } = yield* updates.subscribe;
        const recovered = yield* Stream.runHead(changes).pipe(Effect.forkChild);
        yield* flushCallbacks;
        harness.emit("error", new Error("native installer refused"));
        assert.equal(Option.getOrThrow(yield* Fiber.join(recovered)).errorContext, "install");

        assert.deepEqual(starts, [wsl.id]);
        assert.isFalse((yield* primary.snapshot).desiredRunning);
        assert.isTrue((yield* wsl.snapshot).desiredRunning);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("persists channel changes through the settings service", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const state = yield* updates.setChannel("nightly");
        const persistedSettings = yield* settings.get;

        assert.equal(state.channel, "nightly");
        assert.equal(persistedSettings.updateChannel, "nightly");
        assert.equal(persistedSettings.updateChannelConfiguredByUser, true);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers older releases only to checks that leave the running build's track", () => {
    const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const before = harness.checkAllowedDowngrade.length;
        yield* updates.setChannel("nightly");
        yield* updates.setChannel("latest");
        yield* updates.check("remote-update", { allowDowngrade: true });

        // Back on its own Stable track the build never needs an older release.
        assert.deepEqual(harness.checkAllowedDowngrade.slice(before), [true, false, true]);
        assert.isFalse(harness.allowDowngrade());
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("offers nothing below a track switch's checked release", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-nightly.20261027.1",
      beforeSetUpdateChannel: Effect.void,
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });

        harness.emit("update-available", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);
        harness.emit("update-downloaded", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).downloadedVersion);

        harness.emit("update-available", { version: "1.2.3" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.3");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("keeps a saved Nightly track across a restart without crossing on its own", () => {
    // A Stable build whose switch to Nightly was refused before the app quit; its floor is gone.
    const harness = makeHarness({ savedChannel: "nightly" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");
        const state = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-nightly.20261027.1" }),
        );
        assert.equal(state.channel, "nightly");
        assert.isNull(state.availableVersion);
        assert.equal(state.status, "error");
        assert.equal(state.errorContext, "check");
        assert.isTrue(state.canRetry);
        assert.deepEqual(state.trackMismatch, { buildChannel: "latest" });
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});

describe("describeUpdateErrorCause", () => {
  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];

    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });
});

describe("DesktopUpdates under a managed policy", () => {
  const message = "Example Corp manages T3 Code updates.";
  const managed = (
    policy: Partial<DesktopUpdatePolicy.UpdatePolicy>,
  ): DesktopUpdatePolicy.UpdatePolicy => ({
    ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
    message,
    ...policy,
  });

  it.effect("never checks when updates are off", () => {
    const harness = makeHarness({ policy: managed({ mode: "off" }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const state = yield* updates.getState;
        assert.equal(state.status, "disabled");
        assert.equal(state.message, message);
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.deepEqual(yield* updates.disabledReason, Option.some(message));
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.listenerCount(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("updates from the administrator's feed", () => {
    const harness = makeHarness({
      // Any user can set the mock flag; it must not redirect a managed feed.
      env: { T3CODE_DESKTOP_MOCK_UPDATES: "true" },
      policy: managed({ feedUrl: "https://updates.example.com/t3code" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).status, "idle");
        assert.deepEqual(harness.feedUrls(), [
          { provider: "generic", url: "https://updates.example.com/t3code" },
        ]);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("refuses the nightly channel without nightly", () => {
    const harness = makeHarness({ policy: managed({ allowNightly: false }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* updates.setChannel("nightly").pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelManagedError");
        assert.equal((yield* updates.getState).channel, "latest");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("holds a nightly install until its user switches to stable", () => {
    const harness = makeHarness({
      appVersion: "1.2.3-nightly.20261028.1",
      // A managed app ignores the mock feed, so give it a real one.
      policy: managed({ allowNightly: false, feedUrl: "https://updates.example.com/t3code" }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const held = yield* updates.getState;
        assert.equal(held.channel, "nightly");
        assert.equal(held.status, "disabled");
        assert.include(held.message ?? "", message);
        assert.isTrue(held.channelBlockedByPolicy);
        assert.isTrue((yield* encodeUpdateState(held)).channelBlockedByPolicy);
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.equal(harness.checkCount(), 0);

        const stable = yield* updates.setChannel("latest");
        assert.equal(stable.channel, "latest");
        assert.isTrue(stable.enabled);
        assert.isUndefined(stable.channelBlockedByPolicy);
        assert.equal(harness.checkCount(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("never installs a Linux .deb quietly, even in Install quietly when idle mode", () => {
    const harness = makeHarness({ platform: "linux", packageType: "deb" });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setAutomationMode("install-when-idle");
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.armQuietRelaunch;
        let probes = 0;

        const controller = yield* makeQuietRelaunchController({
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(true),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: updates.getAutomationMode,
          getDownloadedVersion: Effect.succeed("1.2.4"),
          isManualArmed: updates.isQuietRelaunchArmed,
          probeServer: (requestId) =>
            Effect.sync(() => {
              probes += 1;
            }).pipe(
              Effect.as(
                Option.some({
                  version: 1 as const,
                  type: "quietRestartProbeResult" as const,
                  requestId,
                  admitted: true,
                  blockers: [],
                }),
              ),
            ),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (expectedVersion) =>
            updates
              .installQuiet({ expectedVersion, isStillOccluded: Effect.succeed(true) })
              .pipe(Effect.map((result) => result.accepted && !result.failed)),
          publishStatus: updates.setQuietRelaunchStatus,
        });
        yield* controller.scheduleCheck;
        yield* TestClock.adjust("10 minutes");

        assert.equal(probes, 0);
        assert.equal(harness.quitAndInstalls(), 0);
        const { quietRelaunch } = yield* updates.getState;
        assert.isFalse(quietRelaunch?.supported);
        assert.isFalse(quietRelaunch?.armed);
        assert.equal(quietRelaunch?.automation, "notify");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("installs one settle period after the windows hide, not two", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.armQuietRelaunch;

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(false),
          getAutomationMode: Effect.succeed("notify"),
          getDownloadedVersion: updates.getState.pipe(
            Effect.map((state) => (state.status === "downloaded" ? state.downloadedVersion : null)),
          ),
          isManualArmed: updates.isQuietRelaunchArmed,
          probeServer: () => Effect.succeedNone,
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (expectedVersion) =>
            updates
              .installQuiet({ expectedVersion, isStillOccluded: Effect.succeed(true) })
              .pipe(Effect.map((result) => result.accepted && !result.failed)),
          publishStatus: updates.setQuietRelaunchStatus,
        });
        yield* scheduleChecksOnUpdateChanges(updates, controller.scheduleCheck).pipe(
          Effect.forkScoped,
        );
        yield* flushCallbacks;

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        yield* flushCallbacks;
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("stops quiet attempts for a version whose quiet install failed", () => {
    let backendStops = 0;
    const harness = makeHarness({
      stopBackend: Effect.sync(() => {
        backendStops += 1;
      }),
      prepareInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("staging failed"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setAutomationMode("install-when-idle");
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(false),
          getAutomationMode: updates.getAutomationMode,
          getDownloadedVersion: updates.quietInstallVersion,
          isManualArmed: updates.isQuietRelaunchArmed,
          probeServer: () => Effect.succeedNone,
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (expectedVersion) =>
            updates
              .installQuiet({ expectedVersion, isStillOccluded: Effect.succeed(true) })
              .pipe(Effect.map((result) => result.accepted && !result.failed)),
          publishStatus: updates.setQuietRelaunchStatus,
        });
        yield* scheduleChecksOnUpdateChanges(updates, controller.scheduleCheck).pipe(
          Effect.forkScoped,
        );
        yield* flushCallbacks;

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("10 minutes");
        yield* flushCallbacks;
        assert.equal(backendStops, 1);
        assert.isFalse((yield* updates.getState).quietRelaunch?.armed);

        // Arming again is an explicit retry: one more attempt.
        yield* updates.armQuietRelaunch;
        yield* controller.scheduleCheck;
        yield* TestClock.adjust("10 minutes");
        yield* flushCallbacks;
        assert.equal(backendStops, 2);

        // A newly downloaded version is armed again by the automation mode.
        harness.emit("update-available", { version: "1.2.5" });
        harness.emit("update-downloaded", { version: "1.2.5" });
        yield* flushCallbacks;
        assert.equal(yield* updates.quietInstallVersion, "1.2.5");
        yield* TestClock.adjust("10 minutes");
        yield* flushCallbacks;
        assert.equal(backendStops, 3);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "defers a full quiet install without closing tunnels or writing markers when a tunnel opens after the observer re-read",
    () => {
      let activeTunnels = 0;
      let tunnelReads = 0;
      let fenceHeld = false;
      const releasedLeases: string[] = [];
      const harness = makeHarness({
        activeTunnelCount: Effect.sync(() => activeTunnels),
        acquireQuietInstallFence: Effect.sync(() => {
          if (fenceHeld || activeTunnels > 0) return false;
          fenceHeld = true;
          return true;
        }),
        releaseQuietInstallFence: Effect.sync(() => {
          fenceHeld = false;
        }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;
          yield* updates.armQuietRelaunch;

          const controller = yield* makeQuietRelaunchController({
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Effect.sync(() => {
              tunnelReads += 1;
              const sampled = activeTunnels;
              // Simulate a tunnel opening right after the observer's post-probe re-read.
              if (tunnelReads === 2) {
                activeTunnels = 1;
              }
              return sampled;
            }),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Effect.succeed("install-when-idle"),
            getDownloadedVersion: updates.getState.pipe(
              Effect.map((state) =>
                state.status === "downloaded" ? state.downloadedVersion : null,
              ),
            ),
            isManualArmed: Effect.succeed(false),
            probeServer: (requestId) =>
              Effect.succeedSome({
                version: 1,
                type: "quietRestartProbeResult",
                requestId,
                admitted: true,
                blockers: [],
              }),
            releaseServerLease: (requestId) =>
              Effect.sync(() => {
                releasedLeases.push(requestId);
              }),
            executeQuietInstall: (expectedVersion) =>
              updates
                .installQuiet({ expectedVersion, isStillOccluded: Effect.succeed(true) })
                .pipe(Effect.map((result) => result.accepted && !result.failed)),
            publishStatus: updates.setQuietRelaunchStatus,
          });

          yield* controller.evaluate;

          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(harness.installSteps, []);
          assert.equal(harness.updateRestartMarkers.size, 0);
          assert.isUndefined(harness.updateInProgressMarker());
          assert.isUndefined(harness.quietRelaunchMarker());
          assert.equal(harness.installRecords.size, 0);
          assert.isFalse(fenceHeld);
          assert.deepEqual(releasedLeases, ["quiet-relaunch-1"]);
          assert.equal((yield* updates.getState).status, "downloaded");

          // Once the tunnel closes, the full quiet install acquires the fence and proceeds.
          activeTunnels = 0;
          yield* controller.evaluate;
          assert.isTrue(fenceHeld);
          assert.equal(harness.quitAndInstalls(), 1);
          assert.deepEqual(harness.installSteps, ["closeSshTunnels", "quitAndInstall"]);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("installQuiet releases the SSH fence on marker failure and install recovery", () => {
    const markerFailureHarness = makeHarness({ failQuietRelaunchMarkerWrite: true });
    const installFailureHarness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer failed"),
        }),
      ),
    });

    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          markerFailureHarness.emit("update-available", { version: "1.2.4" });
          markerFailureHarness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            expectedVersion: "1.2.4",
            isStillOccluded: Effect.succeed(true),
          });
          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(markerFailureHarness.sshQuietInstallFenceAcquires(), 1);
          assert.equal(markerFailureHarness.sshQuietInstallFenceReleases(), 1);
          assert.isFalse(markerFailureHarness.sshQuietInstallFenceHeld());
          assert.equal(markerFailureHarness.updateRestartMarkers.size, 0);
          assert.isUndefined(markerFailureHarness.updateInProgressMarker());
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), markerFailureHarness.layer)));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          installFailureHarness.emit("update-available", { version: "1.2.4" });
          installFailureHarness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            expectedVersion: "1.2.4",
            isStillOccluded: Effect.succeed(true),
          });
          assert.isTrue(result.accepted);
          assert.isTrue(result.failed);
          assert.equal(installFailureHarness.sshQuietInstallFenceAcquires(), 1);
          assert.equal(installFailureHarness.sshQuietInstallFenceReleases(), 1);
          assert.isFalse(installFailureHarness.sshQuietInstallFenceHeld());
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), installFailureHarness.layer)));
    });
  });

  it.effect("cancelQuietRelaunch withdraws a manual Relaunch when idle request", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        const armed = yield* updates.armQuietRelaunch;
        assert.isTrue(armed.quietRelaunch?.armed);
        assert.isTrue(armed.quietRelaunch?.manual);

        const cancelled = yield* updates.cancelQuietRelaunch;
        assert.isFalse(yield* updates.isQuietRelaunchArmed);
        assert.isFalse(cancelled.quietRelaunch?.armed);
        assert.isFalse(cancelled.quietRelaunch?.manual);

        // "Notify only" is a way out too.
        yield* updates.armQuietRelaunch;
        yield* updates.setAutomationMode("notify");
        assert.isFalse(yield* updates.isQuietRelaunchArmed);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect("a Relaunch when idle request does not carry over to a newer download", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;
        yield* updates.armQuietRelaunch;
        assert.isTrue(yield* updates.isQuietRelaunchArmed);

        harness.emit("update-available", { version: "1.2.5" });
        harness.emit("update-downloaded", { version: "1.2.5" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).downloadedVersion, "1.2.5");
        assert.isFalse(yield* updates.isQuietRelaunchArmed);

        yield* updates.armQuietRelaunch;
        assert.isTrue(yield* updates.isQuietRelaunchArmed);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});
