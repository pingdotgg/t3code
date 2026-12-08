import { assert, describe, it } from "@effect/vitest";
import {
  DESKTOP_DETACHED_BACKEND_HANDOFF_TTL_MS,
  DESKTOP_PRIVILEGED_INSTALL_HANDOFF_TTL_MS,
  DESKTOP_QUIET_RELAUNCH_TTL_MS,
  DESKTOP_UPDATE_RESTART_MARKER_FILE,
  DesktopUpdateStateSchema,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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

  it.effect("checks shortly after startup, every hour, and after a wake", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("59 minutes");
        assert.equal(harness.checkCount(), 1);

        yield* TestClock.adjust("1 minute");
        assert.equal(harness.checkCount(), 2);

        harness.emit("resume");
        yield* TestClock.adjust("15 seconds");
        assert.equal(harness.checkCount(), 3);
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
        const result = yield* updates.installPrepared("1.2.5");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 1);
        assert.equal(installedVersion, "1.2.5");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "installs a newer release discovered during install refresh even when automatic downloads are enabled",
    () => {
      let published = "1.2.4";
      let installedVersion: string | null | undefined;
      const harness = makeHarness({
        checkForUpdates: Effect.sync(() => {
          harness.emit("update-available", { version: published });
        }),
        downloadUpdate: Effect.yieldNow.pipe(
          Effect.andThen(
            Effect.sync(() => {
              harness.emit("update-downloaded", { version: published });
            }),
          ),
        ),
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
          assert.equal((yield* updates.getState).downloadedVersion, "1.2.4");

          yield* updates.setAutomationMode("download");
          published = "1.2.5";
          const result = yield* updates.install;
          assert.isTrue(result.accepted);
          assert.equal(harness.downloadCount(), 2);
          assert.equal(harness.quitAndInstalls(), 1);
          assert.equal(installedVersion, "1.2.5");
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("defers a quiet install when a window appears during its re-download", () => {
    const downloadedFile = "/cache/pending/T3-Code-1.2.4-arm64.zip";
    let windowVisible = false;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
      downloadUpdate: Effect.sync(() => {
        harness.deletedFiles.delete(downloadedFile);
        harness.emit("update-downloaded", { version: "1.2.4", downloadedFile });
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;

        harness.deletedFiles.add(downloadedFile);
        windowVisible = true;
        yield* updates.armQuietRelaunch;
        const result = yield* updates.installQuiet({
          mode: "ui-only",
          expectedVersion: "1.2.4",
          isStillOccluded: Effect.sync(() => !windowVisible),
        });
        assert.isFalse(result.accepted);
        assert.isFalse(result.failed);
        assert.equal(harness.downloadCount(), 2);
        assert.equal(harness.quitAndInstalls(), 0);
        assert.isUndefined(harness.quietRelaunchMarker());
        assert.equal(result.state.status, "downloaded");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "defers a quiet install when a window appears while waiting for an in-flight check",
    () =>
      Effect.gen(function* () {
        const checkStarted = yield* Deferred.make<void>();
        const releaseCheck = yield* Deferred.make<void>();
        let windowVisible = false;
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

            const installFiber = yield* updates
              .installQuiet({
                mode: "ui-only",
                expectedVersion: "1.2.4",
                isStillOccluded: Effect.sync(() => !windowVisible),
              })
              .pipe(Effect.forkScoped);
            yield* flushCallbacks;

            windowVisible = true;
            yield* Deferred.succeed(releaseCheck, undefined);

            assert.isTrue((yield* Fiber.join(checkFiber)).checked);
            const result = yield* Fiber.join(installFiber);
            assert.isFalse(result.accepted);
            assert.isFalse(result.failed);
            assert.equal(harness.quitAndInstalls(), 0);
            assert.isUndefined(harness.quietRelaunchMarker());
            assert.equal(result.state.status, "downloaded");
            assert.isFalse(yield* Ref.get(desktopState.quitting));

            const normalInstall = yield* updates.install;
            assert.isTrue(normalInstall.accepted);
            assert.equal(harness.quitAndInstalls(), 1);
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
      }),
  );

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

  it.effect.each([
    // No readable server-runtime.json, so the owner lookup finds nothing to detach.
    { case: "no owner record", options: {} },
    // A live owner record whose PID neither the primary nor an adopted handoff confirms.
    {
      case: "unconfirmed owner PID",
      options: {
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
        primaryActivePid: Option.none(),
      },
    },
  ])(
    "installQuiet in ui-only mode defers when the live backend owner is unknown ($case)",
    ({ options }) => {
      const harness = makeHarness(options);

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
            serverVersion: "1.2.3",
            serverProtocolVersion: 2,
          });
          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(harness.detachRequests.length, 0);
          assert.notInclude(harness.installSteps, "quitAndInstall");
          assert.isUndefined(harness.quietRelaunchMarker());
          assert.isFalse(yield* Ref.get(desktopState.quitting));

          const normalInstall = yield* updates.install;
          assert.isTrue(normalInstall.accepted);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "installQuiet in ui-only mode writes detached handoff and completes detach handshake before quitAndInstall",
    () => {
      const harness = makeHarness({
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
            serverVersion: "1.2.3",
            serverProtocolVersion: 2,
          });
          assert.isTrue(result.accepted);
          assert.isFalse(result.failed);
          // The ui-only swap closes no tunnels or backends itself; a tunnel's ssh process still
          // dies with the outgoing shell, so the planner defers while any tunnel is open.
          assert.deepEqual(harness.installSteps, ["detachBackend", "quitAndInstall"]);
          assert.equal(harness.detachRequests.length, 1);
          assert.isTrue(harness.detachRequests[0]?.detached);

          const handoff = harness.detachedBackendHandoff();
          assert.isDefined(handoff);
          const parsedHandoff = JSON.parse(handoff ?? "{}");
          assert.equal(parsedHandoff.pid, process.pid);
          assert.equal(parsedHandoff.port, 3773);
          assert.equal(parsedHandoff.targetVersion, "1.2.4");
          assert.equal(parsedHandoff.desktopBootstrapSecret, "test-bootstrap-secret");
          assert.equal(parsedHandoff.desktopBootstrapToken, "test-bootstrap-token");
          assert.equal(
            parsedHandoff.expiresAt - parsedHandoff.createdAt,
            DESKTOP_DETACHED_BACKEND_HANDOFF_TTL_MS,
          );
          const parsedQuietMarker = JSON.parse(harness.quietRelaunchMarker() ?? "{}");
          assert.equal(parsedQuietMarker.targetVersion, "1.2.4");
          assert.equal(
            parsedQuietMarker.expiresAt - parsedQuietMarker.createdAt,
            DESKTOP_QUIET_RELAUNCH_TTL_MS,
          );
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "installQuiet in ui-only mode uses the privileged-install TTL for Linux .deb packages",
    () => {
      const harness = makeHarness({
        platform: "linux",
        packageType: "deb",
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
            serverVersion: "1.2.3",
            serverProtocolVersion: 2,
          });
          assert.isTrue(result.accepted);
          assert.isFalse(result.failed);

          const parsedQuietMarker = JSON.parse(harness.quietRelaunchMarker() ?? "{}");
          assert.equal(
            parsedQuietMarker.expiresAt - parsedQuietMarker.createdAt,
            DESKTOP_PRIVILEGED_INSTALL_HANDOFF_TTL_MS,
          );
          const parsedHandoff = JSON.parse(harness.detachedBackendHandoff() ?? "{}");
          assert.equal(
            parsedHandoff.expiresAt - parsedHandoff.createdAt,
            DESKTOP_PRIVILEGED_INSTALL_HANDOFF_TTL_MS,
          );
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "installQuiet in ui-only mode defers and re-arms the backend if a window becomes visible during the detach handshake",
    () => {
      const harness = makeHarness({
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
            serverVersion: "1.2.3",
            serverProtocolVersion: 2,
            isStillOccluded: Effect.sync(() => harness.detachRequests.length === 0),
          });
          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(harness.installSteps, ["detachBackend", "rearmBackend"]);
          assert.equal(harness.detachRequests.length, 2);
          assert.isTrue(harness.detachRequests[0]?.detached);
          assert.isFalse(harness.detachRequests[1]?.detached);
          assert.isUndefined(harness.detachedBackendHandoff());
          assert.isUndefined(harness.quietRelaunchMarker());
          assert.isFalse(yield* Ref.get(desktopState.quitting));
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "installQuiet in ui-only mode defers if primary backend bootstrap credentials are unavailable",
    () => {
      const harness = makeHarness({
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
        primaryCurrentConfig: Option.none(),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
            serverVersion: "1.2.3",
            serverProtocolVersion: 2,
          });
          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(harness.installSteps, []);
          assert.equal(harness.detachRequests.length, 0);
          assert.isUndefined(harness.detachedBackendHandoff());
          assert.isUndefined(harness.quietRelaunchMarker());
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "installQuiet in ui-only mode defers and re-arms the backend if the detach handshake times out",
    () => {
      const harness = makeHarness({
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
        detachHandshake: "timeout",
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const installFiber = yield* updates
            .installQuiet({
              mode: "ui-only",
              expectedVersion: "1.2.4",
              serverVersion: "1.2.3",
              serverProtocolVersion: 2,
            })
            .pipe(Effect.forkScoped);

          yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
          const result = yield* Fiber.join(installFiber);

          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(harness.installSteps, ["detachBackend", "rearmBackend"]);
          assert.isUndefined(harness.detachedBackendHandoff());
          assert.isUndefined(harness.quietRelaunchMarker());
          assert.equal(harness.detachRequests.length, 2);
          assert.isTrue(harness.detachRequests[0]?.detached);
          assert.isFalse(harness.detachRequests[1]?.detached);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("installQuiet in ui-only mode re-arms the backend if quitAndInstall fails", () => {
    const harness = makeHarness({
      liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer failed"),
        }),
      ),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        harness.emit("update-available", { version: "1.2.4" });
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.armQuietRelaunch;
        const result = yield* updates.installQuiet({
          mode: "ui-only",
          expectedVersion: "1.2.4",
          serverVersion: "1.2.3",
          serverProtocolVersion: 2,
        });
        assert.isTrue(result.accepted);
        assert.isTrue(result.failed);
        assert.deepEqual(harness.installSteps, ["detachBackend", "quitAndInstall", "rearmBackend"]);
        assert.isUndefined(harness.detachedBackendHandoff());
        assert.equal(harness.detachRequests.length, 2);
        assert.isTrue(harness.detachRequests[0]?.detached);
        assert.isFalse(harness.detachRequests[1]?.detached);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "installQuiet defers a UI-only swap while the SSH quiet-install fence is refused",
    () => {
      let fenceAttempts = 0;
      const harness = makeHarness({
        acquireQuietInstallFence: Effect.sync(() => {
          fenceAttempts += 1;
          return false;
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
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
          });
          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(fenceAttempts, 1);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(harness.installSteps, []);
          assert.isUndefined(harness.quietRelaunchMarker());
          assert.isUndefined(harness.detachedBackendHandoff());
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect(
    "installQuiet defers the install when the quiet-relaunch marker cannot be written",
    () => {
      const harness = makeHarness({ failQuietRelaunchMarkerWrite: true });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* flushCallbacks;

          yield* updates.armQuietRelaunch;
          const result = yield* updates.installQuiet({
            mode: "ui-only",
            expectedVersion: "1.2.4",
          });
          assert.isFalse(result.accepted);
          assert.isFalse(result.failed);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.deepEqual(harness.installSteps, []);
          assert.isUndefined(harness.quietRelaunchMarker());
          assert.equal(result.state.status, "downloaded");

          // The deferred install released its action, so a manual install still goes through.
          const manual = yield* updates.install;
          assert.isTrue(manual.accepted);
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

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
          getDownloadedProtocolVersion: updates.getDownloadedProtocolVersion,
          isManualArmed: updates.isQuietRelaunchArmed,
          probeServer: () => Effect.succeedNone,
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (mode, expectedVersion) =>
            updates
              .installQuiet({ mode, expectedVersion })
              .pipe(Effect.map((result) => result.accepted && !result.failed)),
          publishStatus: updates.setQuietRelaunchStatus,
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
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
            getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
            isManualArmed: Effect.succeed(false),
            probeServer: ({ requestId }) =>
              Effect.succeedSome({
                version: 1,
                type: "quietRestartProbeResult",
                requestId,
                admitted: true,
                mode: "full",
                blockers: [],
                serverVersion: "1.2.3",
                serverProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                pendingBackendRollover: false,
              }),
            releaseServerLease: (requestId) =>
              Effect.sync(() => {
                releasedLeases.push(requestId);
              }),
            executeQuietInstall: (mode, expectedVersion) =>
              updates
                .installQuiet({ mode, expectedVersion })
                .pipe(Effect.map((result) => result.accepted && !result.failed)),
            publishStatus: updates.setQuietRelaunchStatus,
            getDetachedBackendVersion: Effect.succeed(null),
            rolloverDetachedBackend: Effect.succeed(false),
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

  it.effect(
    "installQuiet in full mode releases the SSH fence on marker failure and install recovery, and ui-only holds it",
    () => {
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
      const uiOnlyHarness = makeHarness({
        liveHomeOwner: { pid: process.pid, port: 3773, serverVersion: "1.2.3" },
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
              mode: "full",
              expectedVersion: "1.2.4",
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
              mode: "full",
              expectedVersion: "1.2.4",
            });
            assert.isTrue(result.accepted);
            assert.isTrue(result.failed);
            assert.equal(installFailureHarness.sshQuietInstallFenceAcquires(), 1);
            assert.equal(installFailureHarness.sshQuietInstallFenceReleases(), 1);
            assert.isFalse(installFailureHarness.sshQuietInstallFenceHeld());
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), installFailureHarness.layer)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;
            uiOnlyHarness.emit("update-available", { version: "1.2.4" });
            uiOnlyHarness.emit("update-downloaded", { version: "1.2.4" });
            yield* flushCallbacks;

            yield* updates.armQuietRelaunch;
            const result = yield* updates.installQuiet({
              mode: "ui-only",
              expectedVersion: "1.2.4",
            });
            assert.isTrue(result.accepted);
            assert.equal(uiOnlyHarness.sshQuietInstallFenceAcquires(), 1);
            assert.equal(uiOnlyHarness.sshQuietInstallFenceReleases(), 0);
            assert.isTrue(uiOnlyHarness.sshQuietInstallFenceHeld());
          }),
        ).pipe(Effect.provide(Layer.merge(TestClock.layer(), uiOnlyHarness.layer)));
      });
    },
  );

  it.effect(
    "setAutomationMode persists preference and triggers background download when update is available",
    () => {
      const harness = makeHarness();

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          harness.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;
          assert.equal(harness.downloadCount(), 0);

          const nextState = yield* updates.setAutomationMode("install-when-idle");
          assert.equal(nextState.quietRelaunch?.automation, "install-when-idle");
          yield* flushCallbacks;
          assert.equal(harness.downloadCount(), 1);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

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

  it.effect("retries an automatic download of the same offer after it failed", () => {
    let failNextDownload = true;
    const harness = makeHarness({
      downloadUpdate: Effect.suspend(() => {
        if (!failNextDownload) return Effect.void;
        failNextDownload = false;
        return Effect.fail(
          new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
            channel: "latest",
            cause: new Error("net::ERR_CONNECTION_RESET"),
          }),
        );
      }),
    });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setAutomationMode("download");

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.downloadCount(), 1);
        assert.equal((yield* updates.getState).status, "available");

        harness.emit("update-available", { version: "1.2.4" });
        yield* flushCallbacks;
        assert.equal(harness.downloadCount(), 2);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });

  it.effect(
    "captures a valid downloaded orchestrationProtocolVersion and clears it when the download changes or clears",
    () => {
      const harness = makeHarness();

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.isNull(yield* updates.getDownloadedProtocolVersion);

          harness.emit("update-downloaded", {
            version: "1.2.4",
            orchestrationProtocolVersion: 3,
          });
          yield* flushCallbacks;
          assert.equal(yield* updates.getDownloadedProtocolVersion, 3);

          // Preserved when downloadedVersion is preserved.
          harness.emit("update-not-available");
          yield* flushCallbacks;
          assert.equal(yield* updates.getDownloadedProtocolVersion, 3);

          // Cleared when a newer update supersedes the downloaded version.
          harness.emit("update-available", { version: "1.2.5" });
          yield* flushCallbacks;
          assert.isNull((yield* updates.getState).downloadedVersion);
          assert.isNull(yield* updates.getDownloadedProtocolVersion);

          // Invalid or missing protocol versions decode cleanly as null.
          for (const invalid of [0, -1, 1.5, "2", null, undefined]) {
            harness.emit("update-downloaded", {
              version: "1.2.5",
              ...(invalid === undefined ? {} : { orchestrationProtocolVersion: invalid }),
            });
            yield* flushCallbacks;
            assert.equal((yield* updates.getState).downloadedVersion, "1.2.5");
            assert.isNull(yield* updates.getDownloadedProtocolVersion);
          }

          // Cleared on channel switch.
          harness.emit("update-downloaded", {
            version: "1.2.5",
            orchestrationProtocolVersion: 4,
          });
          yield* flushCallbacks;
          assert.equal(yield* updates.getDownloadedProtocolVersion, 4);

          yield* updates.setChannel("nightly");
          assert.isNull((yield* updates.getState).downloadedVersion);
          assert.isNull(yield* updates.getDownloadedProtocolVersion);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );
});
