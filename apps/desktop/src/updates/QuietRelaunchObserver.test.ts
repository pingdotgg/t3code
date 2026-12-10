import {
  type DesktopQuietRelaunchStatus,
  type DesktopTelemetryQuietRestartProbeResult,
  type DesktopUpdateAutomationMode,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  makeQuietRelaunchController,
  resolveDesktopQuietRelaunchPlan,
} from "./QuietRelaunchObserver.ts";

function makeServerDecision(
  overrides: Partial<DesktopTelemetryQuietRestartProbeResult> = {},
): DesktopTelemetryQuietRestartProbeResult {
  return {
    version: 1,
    type: "quietRestartProbeResult",
    requestId: "quiet-relaunch-1",
    admitted: true,
    blockers: [],
    ...overrides,
  };
}

describe("resolveDesktopQuietRelaunchPlan", () => {
  it("defers when any window is visible (such as a second monitor)", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: false,
      activeTunnelCount: 0,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["window_visible"] });
  });

  it("installs when occluded, server idle, and 0 SSH tunnels", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
    });
    assert.deepEqual(plan, { kind: "install" });
  });

  it("defers when another pooled backend (WSL) is running and cannot be probed", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
      unprobedBackendCount: 1,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["active_run"] });

    const withoutPrimary = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.none(),
      hasLocalBackend: false,
      unprobedBackendCount: 1,
    });
    assert.deepEqual(withoutPrimary, { kind: "defer", blockers: ["active_run"] });
  });

  it("defers a server admission while an SSH tunnel is open", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 1,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["ssh_tunnel"] });
  });
});

describe("makeQuietRelaunchController", () => {
  it.effect("never probes or installs in Notify only mode without a manual request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const occluded = yield* Ref.make(false);
        const locked = yield* Ref.make(false);
        const probes = yield* Ref.make(0);
        const installs = yield* Ref.make(0);

        const controller = yield* makeQuietRelaunchController({
          isOccluded: Ref.get(occluded),
          isScreenLocked: Ref.get(locked),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("notify"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          isManualArmed: Effect.succeed(false),
          probeServer: () =>
            Ref.update(probes, (n) => n + 1).pipe(Effect.as(Option.some(makeServerDecision()))),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: () => Ref.update(installs, (n) => n + 1).pipe(Effect.as(true)),
          publishStatus: () => Effect.void,
        });

        yield* controller.scheduleCheck;
        yield* Ref.set(occluded, true);
        yield* controller.handleVisibilityChanged;
        yield* Ref.set(locked, true);
        yield* controller.handleVisibilityChanged;
        yield* controller.handleServerIdle;
        yield* TestClock.adjust("10 minutes");

        assert.equal(yield* Ref.get(probes), 0);
        assert.equal(yield* Ref.get(installs), 0);
      }),
    ),
  );

  it.effect("cancels settle countdown when a window becomes visible before settle expires", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const occludedRef = yield* Ref.make(true);
        const installs = yield* Ref.make<Array<string>>([]);
        const statuses = yield* Ref.make<Array<Omit<DesktopQuietRelaunchStatus, "supported">>>([]);

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Ref.get(occludedRef),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          isManualArmed: Effect.succeed(false),
          probeServer: () => Effect.succeedSome(makeServerDecision()),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (version) =>
            Ref.update(installs, (list) => [...list, version]).pipe(Effect.as(true)),
          publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
        });

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("45 seconds");
        // User switches back before 60s settles -> must cancel!
        yield* Ref.set(occludedRef, false);
        yield* controller.handleVisibilityChanged;
        yield* TestClock.adjust("30 seconds");

        assert.deepEqual(yield* Ref.get(installs), []);

        // Now user hides again for full 60s -> installs quietly!
        yield* Ref.set(occludedRef, true);
        yield* controller.handleVisibilityChanged;
        yield* TestClock.adjust("60 seconds");

        assert.deepEqual(yield* Ref.get(installs), ["1.42.0"]);
      }),
    ),
  );

  it.effect("retries a planned quiet install that did not start", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const attempts = yield* Ref.make(0);
        const releasedLeases = yield* Ref.make<Array<string>>([]);

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          isManualArmed: Effect.succeed(false),
          probeServer: () => Effect.succeedSome(makeServerDecision()),
          releaseServerLease: (requestId) =>
            Ref.update(releasedLeases, (list) => [...list, requestId]),
          // The first attempt is refused, as when the SSH install fence refuses.
          executeQuietInstall: () =>
            Ref.updateAndGet(attempts, (count) => count + 1).pipe(Effect.map((count) => count > 1)),
          publishStatus: () => Effect.void,
        });

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.equal(yield* Ref.get(attempts), 1);
        assert.deepEqual(yield* Ref.get(releasedLeases), ["quiet-relaunch-1"]);

        yield* TestClock.adjust("65 seconds");
        assert.equal(yield* Ref.get(attempts), 2);
      }),
    ),
  );

  it.effect("retries when the server did not answer the probe or refused it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const probes = yield* Ref.make(0);
        const installs = yield* Ref.make<Array<string>>([]);

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          isManualArmed: Effect.succeed(false),
          // No answer first, as when the backend restarts during the probe, then a refusal whose
          // idle message never comes, then an admission.
          probeServer: () =>
            Ref.updateAndGet(probes, (n) => n + 1).pipe(
              Effect.map((n) =>
                n === 1
                  ? Option.none()
                  : Option.some(
                      makeServerDecision(
                        n === 2 ? { admitted: false, blockers: ["active_run"] } : {},
                      ),
                    ),
              ),
            ),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (version) =>
            Ref.update(installs, (list) => [...list, version]).pipe(Effect.as(true)),
          publishStatus: () => Effect.void,
        });

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.equal(yield* Ref.get(probes), 1);
        assert.deepEqual(yield* Ref.get(installs), []);

        yield* TestClock.adjust("65 seconds");
        assert.equal(yield* Ref.get(probes), 2);
        assert.deepEqual(yield* Ref.get(installs), []);

        yield* TestClock.adjust("6 minutes");
        assert.equal(yield* Ref.get(probes), 3);
        assert.deepEqual(yield* Ref.get(installs), ["1.42.0"]);
      }),
    ),
  );

  it.effect("does not install while an unprobed pooled backend is running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const installs = yield* Ref.make<Array<string>>([]);
        const statuses = yield* Ref.make<Array<Omit<DesktopQuietRelaunchStatus, "supported">>>([]);
        const unprobed = yield* Ref.make(1);
        const probes = yield* Ref.make(0);
        const releases = yield* Ref.make(0);

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getUnprobedBackendCount: Ref.get(unprobed),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          isManualArmed: Effect.succeed(false),
          // A WSL backend starts while the first probe is pending.
          probeServer: () =>
            Ref.updateAndGet(probes, (n) => n + 1).pipe(
              Effect.tap((n) => (n === 1 ? Ref.set(unprobed, 1) : Effect.void)),
              Effect.as(Option.some(makeServerDecision())),
            ),
          releaseServerLease: () => Ref.update(releases, (n) => n + 1),
          executeQuietInstall: (version) =>
            Ref.update(installs, (list) => [...list, version]).pipe(Effect.as(true)),
          publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
        });

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual(yield* Ref.get(installs), []);
        assert.deepEqual((yield* Ref.get(statuses)).at(-1)?.blockers, ["active_run"]);
        assert.equal(yield* Ref.get(probes), 0);

        yield* Ref.set(unprobed, 0);
        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual(yield* Ref.get(installs), []);
        assert.equal(yield* Ref.get(releases), 1);

        yield* Ref.set(unprobed, 0);
        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual(yield* Ref.get(installs), ["1.42.0"]);
      }),
    ),
  );

  it.effect("defers an install when a tunnel opens while the server probe runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tunnels = yield* Ref.make(0);
        const installs = yield* Ref.make<Array<string>>([]);

        const controller = yield* makeQuietRelaunchController({
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Ref.get(tunnels),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          isManualArmed: Effect.succeed(false),
          probeServer: () =>
            Ref.set(tunnels, 1).pipe(Effect.as(makeServerDecision()), Effect.asSome),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (version) =>
            Ref.update(installs, (list) => [...list, version]).pipe(Effect.as(true)),
          publishStatus: () => Effect.void,
        });

        yield* controller.evaluate;
        assert.deepEqual(yield* Ref.get(installs), []);
      }),
    ),
  );

  it.effect(
    "proceeds with a tunnel-deferred quiet install after activeTunnelCount drops to 0 without another event",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tunnels = yield* Ref.make(1);
          const probes = yield* Ref.make(0);
          const installs = yield* Ref.make<Array<string>>([]);
          const statuses = yield* Ref.make<Array<Omit<DesktopQuietRelaunchStatus, "supported">>>(
            [],
          );

          const controller = yield* makeQuietRelaunchController({
            settleDelay: () => Duration.seconds(60),
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Ref.get(tunnels),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
            getDownloadedVersion: Effect.succeed("1.42.0"),
            isManualArmed: Effect.succeed(false),
            probeServer: () =>
              Ref.update(probes, (n) => n + 1).pipe(Effect.as(Option.some(makeServerDecision()))),
            releaseServerLease: () => Effect.void,
            executeQuietInstall: (version) =>
              Ref.update(installs, (list) => [...list, version]).pipe(Effect.as(true)),
            publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
          });

          yield* controller.scheduleCheck;
          yield* TestClock.adjust("60 seconds");
          assert.deepEqual(yield* Ref.get(installs), []);
          assert.deepEqual((yield* Ref.get(statuses)).at(-1)?.blockers, ["ssh_tunnel"]);
          assert.equal(yield* Ref.get(probes), 1);

          // While the tunnel stays open, re-checks only read the tunnel count without re-probing.
          yield* TestClock.adjust("10 seconds");
          assert.deepEqual(yield* Ref.get(installs), []);
          assert.equal(yield* Ref.get(probes), 1);

          // Dropping activeTunnelCount to 0 without any external event triggers scheduleCheck -> install.
          yield* Ref.set(tunnels, 0);
          yield* TestClock.adjust("5 seconds");
          assert.deepEqual(yield* Ref.get(installs), []);

          yield* TestClock.adjust("60 seconds");
          assert.deepEqual(yield* Ref.get(installs), ["1.42.0"]);
          assert.equal(yield* Ref.get(probes), 2);
        }),
      ),
  );

  it.effect(
    "stops polling SSH tunnels when disarmed or when a later evaluation is not blocked by tunnels",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tunnels = yield* Ref.make(1);
          const tunnelReads = yield* Ref.make(0);
          const automation = yield* Ref.make<DesktopUpdateAutomationMode>("install-when-idle");
          const decision = yield* Ref.make(makeServerDecision());
          const installs = yield* Ref.make<Array<string>>([]);

          const controller = yield* makeQuietRelaunchController({
            settleDelay: () => Duration.seconds(60),
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Ref.update(tunnelReads, (n) => n + 1).pipe(
              Effect.andThen(Ref.get(tunnels)),
            ),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Ref.get(automation),
            getDownloadedVersion: Effect.succeed("1.42.0"),
            isManualArmed: Effect.succeed(false),
            probeServer: () => Ref.get(decision).pipe(Effect.asSome),
            releaseServerLease: () => Effect.void,
            executeQuietInstall: (version) =>
              Ref.update(installs, (list) => [...list, version]).pipe(Effect.as(true)),
            publishStatus: () => Effect.void,
          });

          yield* controller.evaluate;
          const readsAfterDefer = yield* Ref.get(tunnelReads);
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Ref.get(tunnelReads), readsAfterDefer + 1);

          // A later evaluation blocked only by the server clears the tunnel poller.
          yield* Ref.set(tunnels, 0);
          yield* Ref.set(
            decision,
            makeServerDecision({ admitted: false, blockers: ["active_run"] }),
          );
          yield* controller.evaluate;
          const readsAfterNonTunnelDefer = yield* Ref.get(tunnelReads);
          yield* TestClock.adjust("20 seconds");
          assert.equal(yield* Ref.get(tunnelReads), readsAfterNonTunnelDefer);

          // Re-enter ssh_tunnel deferral, then disarm and verify polling stops immediately.
          yield* Ref.set(tunnels, 1);
          yield* Ref.set(decision, makeServerDecision());
          yield* controller.evaluate;
          const readsAfterSecondDefer = yield* Ref.get(tunnelReads);
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Ref.get(tunnelReads), readsAfterSecondDefer + 1);

          yield* Ref.set(automation, "download");
          yield* controller.scheduleCheck;
          const readsAfterDisarm = yield* Ref.get(tunnelReads);
          yield* Ref.set(tunnels, 0);
          yield* TestClock.adjust("120 seconds");
          assert.equal(yield* Ref.get(tunnelReads), readsAfterDisarm);
          assert.deepEqual(yield* Ref.get(installs), []);
        }),
      ),
  );
});
