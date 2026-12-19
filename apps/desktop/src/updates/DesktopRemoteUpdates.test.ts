import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryRequestDesktopUpdate,
  DesktopTelemetryCommitDesktopUpdate,
  DesktopTelemetryCancelDesktopUpdate,
  DesktopUpdateStatusReport,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRemoteUpdates from "./DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import type { RemoteForkUpdate } from "./RemoteForkUpdate.ts";
import { makeHarness } from "./updatesTestHarness.ts";

// Updater runPromise handlers need real microtasks between test-runtime fiber yields.
const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i += 1) {
    yield* Effect.yieldNow;
    yield* Effect.promise(() => Promise.resolve());
  }
});

const request = (requestId: string): DesktopTelemetryRequestDesktopUpdate => ({
  version: 1,
  type: "requestDesktopUpdate",
  requestId,
});

function runRemoteUpdatesTest(
  harness: ReturnType<typeof makeHarness>,
  body: (context: {
    readonly reports: DesktopUpdateStatusReport[];
    readonly takeTerminalReport: Effect.Effect<DesktopUpdateStatusReport>;
    readonly requests: Queue.Queue<DesktopTelemetryRequestDesktopUpdate>;
    readonly commits: Queue.Queue<DesktopTelemetryCommitDesktopUpdate>;
    readonly cancellations: Queue.Queue<DesktopTelemetryCancelDesktopUpdate>;
  }) => Effect.Effect<void, never, DesktopUpdates.DesktopUpdates | DesktopState.DesktopState>,
  fork?: RemoteForkUpdate,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<DesktopTelemetryRequestDesktopUpdate>();
      const commits = yield* Queue.unbounded<DesktopTelemetryCommitDesktopUpdate>();
      const cancellations = yield* Queue.unbounded<DesktopTelemetryCancelDesktopUpdate>();
      const reports: DesktopUpdateStatusReport[] = [];
      const terminals = yield* Queue.unbounded<DesktopUpdateStatusReport>();
      const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
        latest: Effect.succeedNone,
        changes: Stream.empty,
        encoded: Stream.empty,
        handleControlForSource: () => Effect.void,
        removeControlSource: () => Effect.void,
        publishUpdateReport: (report) =>
          Effect.sync(() => {
            reports.push(report);
          }).pipe(
            Effect.andThen(
              report.outcome === undefined ? Effect.void : Queue.offer(terminals, report),
            ),
            Effect.asVoid,
          ),
        updateRequests: Stream.fromQueue(requests),
        updateCommits: Stream.fromQueue(commits),
        updateCancellations: Stream.fromQueue(cancellations),
      });

      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* DesktopRemoteUpdates.listenForUpdates(fork).pipe(
        Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
      );
      yield* settle;
      yield* body({
        reports,
        takeTerminalReport: Queue.take(terminals),
        requests,
        commits,
        cancellations,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
}

function terminalReports(reports: DesktopUpdateStatusReport[]): DesktopUpdateStatusReport[] {
  return reports.filter((report) => report.outcome !== undefined);
}

describe("DesktopRemoteUpdates", () => {
  it.effect("commits the prepared fork installer once without asking Electron to update", () => {
    const harness = makeHarness();
    let installs = 0;
    return runRemoteUpdatesTest(
      harness,
      ({ requests, takeTerminalReport, commits }) =>
        Effect.gen(function* () {
          yield* Queue.offer(requests, request("fork"));
          const report = yield* takeTerminalReport;
          assert.equal(report.outcome, "ready-to-install");
          assert.equal(report.state.downloadedVersion, "1.2.4");
          assert.equal(installs, 0);
          yield* Queue.offer(requests, request("repeat"));
          assert.equal((yield* takeTerminalReport).preparedRequestId, "fork");
          const commit = { version: 1, type: "commitDesktopUpdate", requestId: "fork" } as const;
          yield* Queue.offer(commits, commit);
          yield* Queue.offer(commits, commit);
          yield* settle;
          assert.equal(installs, 1);
          assert.equal(harness.checkCount(), 0);
          assert.equal(harness.downloadCount(), 0);
          assert.equal(harness.quitAndInstalls(), 0);
          assert.equal(harness.updateRestartMarkers.size, 1);
        }),
      () =>
        Effect.succeed({
          version: "1.2.4",
          ready: Effect.succeed(true),
          install: Effect.sync(() => {
            installs++;
            return null;
          }),
        }),
    );
  });

  it.effect("refuses a discarded fork download without stopping the backend", () => {
    const harness = makeHarness();
    return runRemoteUpdatesTest(
      harness,
      ({ requests, takeTerminalReport, commits }) =>
        Effect.gen(function* () {
          yield* Queue.offer(requests, request("fork"));
          assert.equal((yield* takeTerminalReport).outcome, "ready-to-install");
          yield* Queue.offer(commits, {
            version: 1,
            type: "commitDesktopUpdate",
            requestId: "fork",
          });
          assert.equal((yield* takeTerminalReport).outcome, "failed");
          assert.deepEqual(harness.installSteps, []);
        }),
      () =>
        Effect.succeed({
          version: "1.2.4",
          ready: Effect.succeed(false),
          install: Effect.die("discarded release installed"),
        }),
    );
  });

  it.effect("reports a failed fork check without falling back to the normal updater", () => {
    const harness = makeHarness();
    return runRemoteUpdatesTest(
      harness,
      ({ requests, takeTerminalReport }) =>
        Effect.gen(function* () {
          yield* Queue.offer(requests, request("fork"));
          const result = yield* takeTerminalReport;
          assert.equal(result.outcome, "failed");
          assert.equal(result.reason, "Checksum mismatch");
          assert.equal(harness.checkCount(), 0);
          assert.deepEqual(harness.installSteps, []);
        }),
      () => Effect.fail("Checksum mismatch"),
    );
  });

  it.effect("recovers the backend if the fork helper cannot start", () => {
    const harness = makeHarness();
    return runRemoteUpdatesTest(
      harness,
      ({ requests, commits, takeTerminalReport }) =>
        Effect.gen(function* () {
          yield* Queue.offer(requests, request("fork"));
          assert.equal((yield* takeTerminalReport).outcome, "ready-to-install");
          yield* Queue.offer(commits, {
            version: 1,
            type: "commitDesktopUpdate",
            requestId: "fork",
          });
          const result = yield* takeTerminalReport;
          assert.equal(result.outcome, "failed");
          assert.equal(result.reason, "Could not unpack app");
          assert.include(harness.installSteps, "startBackend");
          assert.equal(harness.updateRestartMarkers.size, 0);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      () =>
        Effect.succeed({
          version: "1.2.4",
          ready: Effect.succeed(true),
          install: Effect.succeed("Could not unpack app"),
        }),
    );
  });

  it.effect("drives check, download, and install with no local confirmation", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests, commits }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-1"));
        yield* settle;
        assert.equal(harness.checkCount(), 1);

        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        const terminals = terminalReports(reports);
        assert.equal(terminals.length, 1);
        assert.equal(terminals[0]?.outcome, "ready-to-install");
        assert.equal(terminals[0]?.requestId, "req-1");
        assert.equal(harness.quitAndInstalls(), 0);

        yield* Queue.offer(requests, request("req-retry"));
        yield* settle;
        assert.deepEqual(
          terminalReports(reports).map((report) => report.outcome),
          ["ready-to-install", "ready-to-install"],
        );
        assert.equal(terminalReports(reports)[1]?.requestId, "req-retry");
        assert.equal(terminalReports(reports)[1]?.preparedRequestId, "req-1");
        assert.equal(harness.quitAndInstalls(), 0);
        assert.equal(harness.downloadCount(), 1);

        yield* Queue.offer(requests, {
          ...request("req-other-track"),
          channel: "nightly",
          targetVersion: "1.2.4-nightly.20261027.1",
        });
        yield* settle;
        assert.equal(terminalReports(reports)[2]?.outcome, "failed");
        assert.equal(
          terminalReports(reports)[2]?.reason,
          "A prepared desktop update is already in progress.",
        );

        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-1",
        });
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);

        const statuses = reports
          .filter((report) => report.requestId === "req-1")
          .map((report) => report.state.status);
        assert.include(statuses, "available");
        assert.include(statuses, "downloaded");
      }),
    );
  });

  it.effect.each([
    { current: "1.2.3", cached: "1.2.4", published: "1.2.5" },
    {
      current: "1.2.4-nightly.20261001.1",
      cached: "1.2.4-nightly.20261002.2",
      published: "1.2.5-nightly.20261003.3",
    },
  ])(
    "refreshes $cached behind a 1.2.5 fleet target without switching tracks",
    ({ current, cached, published }) => {
      const harness = makeHarness({
        appVersion: current,
        checkForUpdates: Effect.sync(() =>
          harness.emit("update-available", { version: published }),
        ),
        downloadUpdate: Effect.sync(() =>
          harness.emit("update-downloaded", { version: published }),
        ),
      });
      return runRemoteUpdatesTest(harness, ({ requests, takeTerminalReport }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            const { changes } = yield* updates.subscribe;
            harness.emit("update-downloaded", { version: cached });
            yield* Stream.runHead(changes);
            yield* Queue.offer(requests, { ...request("newer"), targetVersion: "1.2.5" });
            yield* TestClock.adjust("1 second");
            const prepared = yield* takeTerminalReport;
            assert.equal(prepared.outcome, "ready-to-install");
            assert.equal(prepared.state.downloadedVersion, published);
            assert.equal(harness.downloadCount(), 1);
          }),
        ),
      );
    },
  );

  it.effect("does not renew the preparation lease when a retry recovers its token", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests, commits }) =>
      Effect.gen(function* () {
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;
        yield* Queue.offer(requests, request("req-original"));
        yield* settle;

        yield* TestClock.adjust(Duration.minutes(4));
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        yield* Queue.offer(requests, request("req-retry"));
        yield* settle;
        assert.equal(terminalReports(reports)[1]?.preparedRequestId, "req-original");

        yield* TestClock.adjust(Duration.minutes(1));
        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-original",
        });
        yield* settle;
        assert.equal(
          terminalReports(reports)[2]?.reason,
          "This desktop update is no longer prepared.",
        );
        assert.equal(harness.quitAndInstalls(), 0);

        yield* Queue.offer(requests, request("req-new"));
        yield* settle;
        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-new",
        });
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    );
  });

  it.effect("switches to the requested track before preparing its release", () => {
    // In-memory settings keep the channel write off real disk I/O.
    const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* Queue.offer(requests, {
          ...request("req-switch"),
          channel: "nightly",
          targetVersion: "1.2.4-nightly.20261027.1",
        });
        yield* settle;
        assert.equal((yield* updates.getState).channel, "nightly");

        harness.emit("update-available", { version: "1.2.4-nightly.20261027.1" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4-nightly.20261027.1" });
        yield* settle;

        const terminals = terminalReports(reports);
        assert.deepEqual(
          terminals.map((report) => [report.requestId, report.outcome]),
          [["req-switch", "ready-to-install"]],
        );
        assert.equal(terminals[0]?.state.downloadedVersion, "1.2.4-nightly.20261027.1");
      }),
    );
  });

  it.effect(
    "refuses a crossing whose feed has only an older build, and never offers it later",
    () => {
      const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

      return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const older = "1.2.4-nightly.20261020.1";
          yield* Queue.offer(requests, {
            ...request("req-older"),
            channel: "nightly",
            targetVersion: "1.2.4-nightly.20261027.1",
          });
          yield* settle;
          // Answers the track change's check, then the request's own check.
          harness.emit("update-available", { version: older });
          yield* settle;
          harness.emit("update-available", { version: older });
          yield* settle;

          assert.deepEqual(
            terminalReports(reports).map((report) => [report.outcome, report.reason]),
            [["failed", "The desktop app found no build of 1.2.4-nightly.20261027.1."]],
          );
          // The saved track is the user's intent; a retry picks it up from here.
          assert.equal((yield* updates.getState).channel, "nightly");

          // A plain update afterwards cannot reach the build the switch refused.
          yield* Queue.offer(requests, request("req-plain"));
          yield* settle;
          harness.emit("update-available", { version: older });
          yield* settle;
          assert.isNull((yield* updates.getState).availableVersion);
          assert.equal(harness.downloadCount(), 0);
        }),
      );
    },
  );

  it.effect("only saves the track on a host already running the release", () => {
    const harness = makeHarness({ savedChannel: "nightly" });

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* Queue.offer(requests, {
          ...request("req-track-only"),
          channel: "latest",
          targetVersion: "1.2.3",
        });
        yield* settle;
        // Even with a newer build on the feed, the host only saves its track.
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;

        assert.deepEqual(
          terminalReports(reports).map((report) => report.outcome),
          ["up-to-date"],
        );
        assert.equal((yield* updates.getState).channel, "latest");
        assert.equal(harness.downloadCount(), 0);
      }),
    );
  });

  it.effect("fails a crossing to an older-numbered Stable that the feed does not offer", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-nightly.20261027.1",
      beforeSetUpdateChannel: Effect.void,
    });

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, {
          ...request("req-to-stable"),
          channel: "latest",
          targetVersion: "1.2.3",
        });
        yield* settle;
        harness.emit("update-not-available");
        yield* settle;
        harness.emit("update-not-available");
        yield* settle;

        // Still on Nightly, though the target is numbered below this build.
        assert.deepEqual(
          terminalReports(reports).map((report) => [report.outcome, report.reason]),
          [["failed", "The desktop app found no build of 1.2.3."]],
        );
      }),
    );
  });

  it.effect("accepts a newer build than the checked release on the requested track", () => {
    const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        const newer = "1.2.4-nightly.20261028.2";
        yield* Queue.offer(requests, {
          ...request("req-newer"),
          channel: "nightly",
          targetVersion: "1.2.4-nightly.20261027.1",
        });
        yield* settle;
        harness.emit("update-available", { version: newer });
        yield* settle;
        harness.emit("update-downloaded", { version: newer });
        yield* settle;

        assert.deepEqual(
          terminalReports(reports).map((report) => [
            report.outcome,
            report.state.downloadedVersion,
          ]),
          [["ready-to-install", newer]],
        );
      }),
    );
  });

  it.effect("reports a failed outcome when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("spawn failed"),
        }),
      ),
    });

    return runRemoteUpdatesTest(harness, ({ reports, requests, commits }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-4"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-4",
        });
        yield* settle;

        const terminals = terminalReports(reports);
        assert.deepEqual(
          terminals.map((report) => report.outcome),
          ["ready-to-install", "failed"],
        );
        assert.equal(terminals[1]?.state.errorContext, "install");
      }),
    );
  });

  it.effect("does not misread a lingering install error as a failed retry", () => {
    let installAttempts = 0;
    const harness = makeHarness({
      quitAndInstall: Effect.suspend(() => {
        installAttempts += 1;
        return installAttempts === 1
          ? Effect.fail(
              new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
                channel: "latest",
                isSilent: true,
                isForceRunAfter: true,
                cause: new Error("first attempt failed"),
              }),
            )
          : Effect.void;
      }),
    });

    return runRemoteUpdatesTest(harness, ({ reports, requests, commits }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-5"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;
        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-5",
        });
        yield* settle;
        yield* Queue.offer(requests, request("req-6"));
        yield* settle;
        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-6",
        });
        yield* settle;

        const retryTerminals = terminalReports(reports).filter(
          (report) => report.requestId === "req-6",
        );
        assert.deepEqual(
          retryTerminals.map((report) => report.outcome),
          ["ready-to-install"],
        );
        assert.equal(harness.quitAndInstalls(), 2);
      }),
    );
  });

  it.effect("retries a download refused while the check still holds the reservation", () => {
    const releaseCheck = Deferred.makeUnsafe<void>();
    const harness = makeHarness({ checkForUpdates: Deferred.await(releaseCheck) });

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-8"));
        yield* settle;
        assert.equal(harness.checkCount(), 1);

        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        assert.equal(harness.downloadCount(), 0);

        yield* Deferred.succeed(releaseCheck, undefined);
        yield* settle;
        yield* TestClock.adjust(Duration.millis(300));
        yield* settle;
        assert.equal(harness.downloadCount(), 1);

        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;
        assert.deepEqual(
          terminalReports(reports).map((report) => report.outcome),
          ["ready-to-install"],
        );
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });

  it.effect("waits for the download reservation before reporting prepared", () => {
    const releaseDownload = Deferred.makeUnsafe<void>();
    const harness = makeHarness({ downloadUpdate: Deferred.await(releaseDownload) });

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-10"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;
        assert.deepEqual(terminalReports(reports), []);
        assert.equal(harness.quitAndInstalls(), 0);

        yield* Deferred.succeed(releaseDownload, undefined);
        yield* settle;
        yield* TestClock.adjust(Duration.millis(300));
        yield* settle;
        assert.deepEqual(
          terminalReports(reports).map((report) => report.outcome),
          ["ready-to-install"],
        );
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });

  it.effect("does not run the installer twice for a repeated commit", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ requests, commits }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-repeat"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        const commit = {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-repeat",
        } as const;
        yield* Queue.offer(commits, commit);
        yield* settle;
        yield* Queue.offer(commits, commit);
        yield* settle;

        assert.equal(harness.quitAndInstalls(), 1);
      }),
    );
  });

  it.effect("cancels an active preparation so the next request can run", () => {
    const releaseCheck = Deferred.makeUnsafe<void>();
    const harness = makeHarness({ checkForUpdates: Deferred.await(releaseCheck) });

    return runRemoteUpdatesTest(harness, ({ requests, cancellations }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-cancel"));
        yield* settle;
        yield* Queue.offer(cancellations, {
          version: 1,
          type: "cancelDesktopUpdate",
          requestId: "req-cancel",
        });
        yield* settle;
        yield* Deferred.succeed(releaseCheck, undefined);
        yield* Queue.offer(requests, request("req-next"));
        yield* settle;

        assert.equal(harness.checkCount(), 2);
      }),
    );
  });

  it.effect("does not install after cancellation wins the commit claim", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests, commits, cancellations }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-cancel-before-commit"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        yield* Queue.offer(cancellations, {
          version: 1,
          type: "cancelDesktopUpdate",
          requestId: "req-cancel-before-commit",
        });
        yield* settle;
        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-cancel-before-commit",
        });
        yield* settle;

        assert.equal(harness.quitAndInstalls(), 0);
        assert.deepEqual(
          terminalReports(reports)
            .filter((report) => report.requestId === "req-cancel-before-commit")
            .map((report) => report.outcome),
          ["ready-to-install", "failed"],
        );
      }),
    );
  });

  it.effect("prepares the replacement for a release that did not apply before restart", () => {
    let published = "1.2.4";
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: published })),
    });

    return runRemoteUpdatesTest(harness, ({ takeTerminalReport, requests }) =>
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        const checked = yield* updates.check("poll");
        assert.equal(checked.state.notAppliedVersion, "1.2.4");
        assert.equal(checked.state.availableVersion, "1.2.4");

        published = "1.2.5";
        yield* Queue.offer(requests, request("req-retry-after-failed-install"));
        yield* TestClock.adjust(Duration.seconds(1));
        const retry = yield* takeTerminalReport;
        assert.isUndefined(retry.reason);
        assert.equal(retry.outcome, "ready-to-install");
        assert.equal(retry.state.downloadedVersion, "1.2.5");
      }),
    );
  });

  it.effect("refuses a remote retry while the feed still offers the failed release", () => {
    const harness = makeHarness({
      installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: "1.2.4" })),
    });
    return runRemoteUpdatesTest(harness, ({ takeTerminalReport, requests }) =>
      Effect.gen(function* () {
        yield* (yield* DesktopUpdates.DesktopUpdates).check("poll");
        yield* Queue.offer(requests, request("req-retry-same-release"));
        yield* TestClock.adjust(Duration.seconds(1));
        const retry = yield* takeTerminalReport;
        assert.deepEqual([retry.outcome, harness.downloadCount()], ["failed", 0]);
        assert.include(retry.reason ?? "", "1.2.4 did not apply");
      }),
    );
  });

  it.effect("reports up-to-date without installing when there is no update", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-2"));
        yield* settle;
        harness.emit("update-not-available");
        yield* settle;

        const terminals = terminalReports(reports);
        assert.equal(terminals.length, 1);
        assert.equal(terminals[0]?.outcome, "up-to-date");
        assert.equal(terminals[0]?.requestId, "req-2");
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });
});
