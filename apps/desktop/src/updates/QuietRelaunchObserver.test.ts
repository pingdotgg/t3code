import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopQuietRelaunchStatus,
  type DesktopQuietRestartMode,
  type DesktopTelemetryQuietRestartProbeResult,
  type DesktopUpdateAutomationMode,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  allowsUiOnlyDetach,
  makeDetachedBackendRollover,
  makeQuietRelaunchController,
  resolveDesktopQuietRelaunchPlan,
} from "./QuietRelaunchObserver.ts";
import type { DetachedBackendHandoff } from "./quietRelaunchMarker.ts";

function makeServerDecision(
  overrides: Partial<DesktopTelemetryQuietRestartProbeResult> = {},
): DesktopTelemetryQuietRestartProbeResult {
  return {
    version: 1,
    type: "quietRestartProbeResult",
    requestId: "quiet-relaunch-1",
    admitted: true,
    mode: "full",
    blockers: [],
    serverVersion: "1.41.0",
    serverProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    pendingBackendRollover: false,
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
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["window_visible"] });
  });

  it("chooses Phase 1 full relaunch when occluded, server idle, and 0 SSH tunnels", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    assert.deepEqual(plan, { kind: "install", mode: "full", blockers: [] });
  });

  it("defers when another pooled backend (WSL) is running and cannot be probed", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      unprobedBackendCount: 1,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["active_run"] });

    const withoutPrimary = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.none(),
      hasLocalBackend: false,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      unprobedBackendCount: 1,
    });
    assert.deepEqual(withoutPrimary, { kind: "defer", blockers: ["active_run"] });
  });

  it("chooses Phase 2 ui-only swap when remote phone is connected and protocol is compatible", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(
        makeServerDecision({
          admitted: true,
          mode: "ui-only",
          blockers: ["remote_client"],
          pendingBackendRollover: true,
        }),
      ),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    assert.deepEqual(plan, { kind: "install", mode: "ui-only", blockers: ["remote_client"] });
  });

  it("defers a full admission while an SSH tunnel is open instead of downgrading to a ui-only swap", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 1,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    // A tunnel's ssh process dies with the outgoing shell, so a ui-only swap would lose it.
    assert.deepEqual(plan, { kind: "defer", blockers: ["ssh_tunnel"] });
  });

  it("defers a server ui-only admission while an SSH tunnel is open", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 1,
      serverDecision: Option.some(
        makeServerDecision({
          admitted: true,
          mode: "ui-only",
          blockers: ["remote_client"],
          pendingBackendRollover: true,
        }),
      ),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["remote_client", "ssh_tunnel"] });
  });

  it("defers cleanly when protocol is incompatible and a remote client is connected", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(
        makeServerDecision({
          admitted: false,
          mode: null,
          blockers: ["remote_client", "protocol_incompatible"],
        }),
      ),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
    });
    assert.deepEqual(plan, {
      kind: "defer",
      blockers: ["remote_client", "protocol_incompatible"],
    });
  });

  it("defers instead of planning ui-only when downloaded protocol version is unknown", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(
        makeServerDecision({
          admitted: true,
          mode: "ui-only",
          blockers: ["remote_client"],
          pendingBackendRollover: true,
        }),
      ),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: null,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["remote_client"] });
  });

  it("still chooses full relaunch when downloaded protocol version is unknown and server admits full", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(makeServerDecision()),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: null,
    });
    assert.deepEqual(plan, { kind: "install", mode: "full", blockers: [] });
  });

  it("defers when downloaded protocol mismatches server protocol even if server returns ui-only", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(
        makeServerDecision({
          admitted: true,
          mode: "ui-only",
          blockers: ["remote_client"],
          pendingBackendRollover: true,
        }),
      ),
      hasLocalBackend: true,
      allowUiOnlyDetach: true,
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["remote_client"] });
  });
});

describe("allowsUiOnlyDetach", () => {
  it("defers a busy server on an AppImage instead of swapping only the UI shell", () => {
    const plan = resolveDesktopQuietRelaunchPlan({
      occluded: true,
      activeTunnelCount: 0,
      serverDecision: Option.some(
        makeServerDecision({ admitted: true, mode: "ui-only", blockers: ["active_run"] }),
      ),
      hasLocalBackend: true,
      allowUiOnlyDetach: allowsUiOnlyDetach({
        platform: "linux",
        appImagePath: Option.some("/home/user/Apps/T3-Code.AppImage"),
      }),
      targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    assert.deepEqual(plan, { kind: "defer", blockers: ["active_run"] });
  });
});

describe("makeQuietRelaunchController", () => {
  it.effect("cancels settle countdown when a window becomes visible before settle expires", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const occludedRef = yield* Ref.make(true);
        const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);
        const statuses = yield* Ref.make<Array<DesktopQuietRelaunchStatus>>([]);

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Ref.get(occludedRef),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
          isManualArmed: Effect.succeed(false),
          probeServer: () => Effect.succeedSome(makeServerDecision()),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (mode) =>
            Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
          publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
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

        assert.deepEqual(yield* Ref.get(installs), ["full"]);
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
          getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
          isManualArmed: Effect.succeed(false),
          probeServer: () => Effect.succeedSome(makeServerDecision()),
          releaseServerLease: (requestId) =>
            Ref.update(releasedLeases, (list) => [...list, requestId]),
          // The first attempt is refused, as when the SSH install fence refuses.
          executeQuietInstall: () =>
            Ref.updateAndGet(attempts, (count) => count + 1).pipe(Effect.map((count) => count > 1)),
          publishStatus: () => Effect.void,
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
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

  it.effect("does not install while an unprobed pooled backend is running", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);
        const statuses = yield* Ref.make<Array<DesktopQuietRelaunchStatus>>([]);
        const unprobed = yield* Ref.make(1);

        const controller = yield* makeQuietRelaunchController({
          settleDelay: () => Duration.seconds(60),
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getUnprobedBackendCount: Ref.get(unprobed),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
          isManualArmed: Effect.succeed(false),
          probeServer: () => Effect.succeedSome(makeServerDecision()),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (mode) =>
            Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
          publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
        });

        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual(yield* Ref.get(installs), []);
        assert.deepEqual((yield* Ref.get(statuses)).at(-1)?.blockers, ["active_run"]);

        yield* Ref.set(unprobed, 0);
        yield* controller.scheduleCheck;
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual(yield* Ref.get(installs), ["full"]);
      }),
    ),
  );

  it.effect(
    "defers the relaunch while an SSH tunnel is open instead of swapping the UI shell",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);
          const statuses = yield* Ref.make<Array<DesktopQuietRelaunchStatus>>([]);

          const controller = yield* makeQuietRelaunchController({
            settleDelay: () => Duration.seconds(60),
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Effect.succeed(1),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
            getDownloadedVersion: Effect.succeed("1.42.0"),
            getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
            isManualArmed: Effect.succeed(false),
            probeServer: () =>
              Effect.succeedSome(
                makeServerDecision({
                  admitted: true,
                  mode: "ui-only",
                  blockers: ["remote_client"],
                  pendingBackendRollover: true,
                }),
              ),
            releaseServerLease: () => Effect.void,
            executeQuietInstall: (mode) =>
              Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
            publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
            getDetachedBackendVersion: Effect.succeed(null),
            rolloverDetachedBackend: Effect.succeed(false),
          });

          yield* controller.evaluate;

          // The open tunnel must block the ui-only swap entirely.
          assert.deepEqual(yield* Ref.get(installs), []);
          assert.deepEqual(yield* Ref.get(statuses), [
            {
              automation: "install-when-idle",
              armed: true,
              manual: false,
              mode: null,
              blockers: ["remote_client", "ssh_tunnel"],
              detachedBackendVersion: null,
              pendingBackendRollover: false,
            },
          ]);
        }),
      ),
  );

  it.effect(
    "triggers Phase 2 detached backend rollover automatically when server becomes idle",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const detachedRef = yield* Ref.make<string | null>("1.41.0");
          const rollovers = yield* Ref.make(0);

          const controller = yield* makeQuietRelaunchController({
            isOccluded: Effect.succeed(false),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Effect.succeed(0),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
            getDownloadedVersion: Effect.succeed(null),
            getDownloadedProtocolVersion: Effect.succeed(null),
            isManualArmed: Effect.succeed(false),
            probeServer: () => Effect.succeedNone,
            releaseServerLease: () => Effect.void,
            executeQuietInstall: () => Effect.succeed(false),
            publishStatus: () => Effect.void,
            getDetachedBackendVersion: Ref.get(detachedRef),
            rolloverDetachedBackend: Ref.update(rollovers, (n) => n + 1).pipe(
              Effect.andThen(Ref.set(detachedRef, null)),
              Effect.as(true),
            ),
          });

          // Busy signal does nothing.
          yield* controller.handleServerIdleChanged(false);
          assert.equal(yield* Ref.get(rollovers), 0);

          // Idle transition rolls over the detached older backend cleanly.
          yield* controller.handleServerIdleChanged(true);
          assert.equal(yield* Ref.get(rollovers), 1);
          assert.equal(yield* Ref.get(detachedRef), null);
        }),
      ),
  );

  it.effect(
    "probes with allowUiOnlyDetach false when downloaded protocol is unknown, defers when busy, and allows full when idle",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const probeInputs = yield* Ref.make<
            Array<{
              readonly targetProtocolVersion: number;
              readonly allowUiOnlyDetach: boolean;
            }>
          >([]);
          const decisionRef = yield* Ref.make(
            makeServerDecision({
              admitted: false,
              mode: null,
              blockers: ["remote_client"],
            }),
          );
          const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);

          const controller = yield* makeQuietRelaunchController({
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Effect.succeed(0),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
            getDownloadedVersion: Effect.succeed("1.42.0"),
            getDownloadedProtocolVersion: Effect.succeed(null),
            isManualArmed: Effect.succeed(false),
            probeServer: (input) =>
              Ref.update(probeInputs, (list) => [
                ...list,
                {
                  targetProtocolVersion: input.targetProtocolVersion,
                  allowUiOnlyDetach: input.allowUiOnlyDetach,
                },
              ]).pipe(Effect.andThen(Ref.get(decisionRef)), Effect.asSome),
            releaseServerLease: () => Effect.void,
            executeQuietInstall: (mode) =>
              Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
            publishStatus: () => Effect.void,
            getDetachedBackendVersion: Effect.succeed(null),
            rolloverDetachedBackend: Effect.succeed(false),
          });

          yield* controller.evaluate;
          assert.deepEqual(yield* Ref.get(installs), []);
          assert.deepEqual(yield* Ref.get(probeInputs), [
            {
              targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              allowUiOnlyDetach: false,
            },
          ]);

          // Even if a server returns ui-only despite allowUiOnlyDetach: false, unknown protocol never installs ui-only.
          yield* Ref.set(
            decisionRef,
            makeServerDecision({
              admitted: true,
              mode: "ui-only",
              blockers: ["remote_client"],
              pendingBackendRollover: true,
            }),
          );
          yield* controller.evaluate;
          assert.deepEqual(yield* Ref.get(installs), []);

          // Full restart is still allowed when the server becomes completely idle.
          yield* Ref.set(decisionRef, makeServerDecision());
          yield* controller.evaluate;
          assert.deepEqual(yield* Ref.get(installs), ["full"]);
        }),
      ),
  );

  it.effect("defers a full install when a tunnel opens while the server probe runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tunnels = yield* Ref.make(0);
        const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);

        const controller = yield* makeQuietRelaunchController({
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Ref.get(tunnels),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          getDownloadedProtocolVersion: Effect.succeed(null),
          isManualArmed: Effect.succeed(false),
          probeServer: () =>
            Ref.set(tunnels, 1).pipe(Effect.as(makeServerDecision()), Effect.asSome),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (mode) =>
            Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
          publishStatus: () => Effect.void,
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
        });

        yield* controller.evaluate;
        assert.deepEqual(yield* Ref.get(installs), []);
      }),
    ),
  );

  it.effect("defers ui-only swap when downloaded protocol mismatches server protocol", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const probeInputs = yield* Ref.make<
          Array<{
            readonly targetProtocolVersion: number;
            readonly allowUiOnlyDetach: boolean;
          }>
        >([]);
        const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);
        const statuses = yield* Ref.make<Array<DesktopQuietRelaunchStatus>>([]);

        const controller = yield* makeQuietRelaunchController({
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION + 1),
          isManualArmed: Effect.succeed(false),
          probeServer: (input) =>
            Ref.update(probeInputs, (list) => [
              ...list,
              {
                targetProtocolVersion: input.targetProtocolVersion,
                allowUiOnlyDetach: input.allowUiOnlyDetach,
              },
            ]).pipe(
              Effect.as(
                Option.some(
                  makeServerDecision({
                    admitted: false,
                    mode: null,
                    blockers: ["remote_client", "protocol_incompatible"],
                  }),
                ),
              ),
            ),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (mode) =>
            Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
          publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
        });

        yield* controller.evaluate;
        assert.deepEqual(yield* Ref.get(probeInputs), [
          {
            targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
            allowUiOnlyDetach: true,
          },
        ]);
        assert.deepEqual(yield* Ref.get(installs), []);
        assert.deepEqual(yield* Ref.get(statuses), [
          {
            automation: "install-when-idle",
            armed: true,
            manual: false,
            mode: null,
            blockers: ["remote_client", "protocol_incompatible"],
            detachedBackendVersion: null,
            pendingBackendRollover: false,
          },
        ]);
      }),
    ),
  );

  it.effect("allows ui-only swap when downloaded protocol matches server protocol", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const probeInputs = yield* Ref.make<
          Array<{
            readonly targetProtocolVersion: number;
            readonly allowUiOnlyDetach: boolean;
          }>
        >([]);
        const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);

        const controller = yield* makeQuietRelaunchController({
          isOccluded: Effect.succeed(true),
          isScreenLocked: Effect.succeed(false),
          getActiveTunnelCount: Effect.succeed(0),
          hasLocalBackend: Effect.succeed(true),
          getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
          getDownloadedVersion: Effect.succeed("1.42.0"),
          getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
          isManualArmed: Effect.succeed(false),
          probeServer: (input) =>
            Ref.update(probeInputs, (list) => [
              ...list,
              {
                targetProtocolVersion: input.targetProtocolVersion,
                allowUiOnlyDetach: input.allowUiOnlyDetach,
              },
            ]).pipe(
              Effect.as(
                Option.some(
                  makeServerDecision({
                    admitted: true,
                    mode: "ui-only",
                    blockers: ["remote_client"],
                    pendingBackendRollover: true,
                  }),
                ),
              ),
            ),
          releaseServerLease: () => Effect.void,
          executeQuietInstall: (mode) =>
            Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
          publishStatus: () => Effect.void,
          getDetachedBackendVersion: Effect.succeed(null),
          rolloverDetachedBackend: Effect.succeed(false),
        });

        yield* controller.evaluate;
        assert.deepEqual(yield* Ref.get(probeInputs), [
          {
            targetProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            allowUiOnlyDetach: true,
          },
        ]);
        assert.deepEqual(yield* Ref.get(installs), ["ui-only"]);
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
          const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);
          const statuses = yield* Ref.make<Array<DesktopQuietRelaunchStatus>>([]);

          const controller = yield* makeQuietRelaunchController({
            settleDelay: () => Duration.seconds(60),
            isOccluded: Effect.succeed(true),
            isScreenLocked: Effect.succeed(false),
            getActiveTunnelCount: Ref.get(tunnels),
            hasLocalBackend: Effect.succeed(true),
            getAutomationMode: Effect.succeed<DesktopUpdateAutomationMode>("install-when-idle"),
            getDownloadedVersion: Effect.succeed("1.42.0"),
            getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
            isManualArmed: Effect.succeed(false),
            probeServer: () =>
              Ref.update(probes, (n) => n + 1).pipe(Effect.as(Option.some(makeServerDecision()))),
            releaseServerLease: () => Effect.void,
            executeQuietInstall: (mode) =>
              Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
            publishStatus: (status) => Ref.update(statuses, (list) => [...list, status]),
            getDetachedBackendVersion: Effect.succeed(null),
            rolloverDetachedBackend: Effect.succeed(false),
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
          assert.deepEqual(yield* Ref.get(installs), ["full"]);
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
          const installs = yield* Ref.make<Array<DesktopQuietRestartMode>>([]);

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
            getDownloadedProtocolVersion: Effect.succeed(ORCHESTRATION_PROTOCOL_VERSION),
            isManualArmed: Effect.succeed(false),
            probeServer: () => Ref.get(decision).pipe(Effect.asSome),
            releaseServerLease: () => Effect.void,
            executeQuietInstall: (mode) =>
              Ref.update(installs, (list) => [...list, mode]).pipe(Effect.as(true)),
            publishStatus: () => Effect.void,
            getDetachedBackendVersion: Effect.succeed(null),
            rolloverDetachedBackend: Effect.succeed(false),
          });

          yield* controller.evaluate;
          const readsAfterDefer = yield* Ref.get(tunnelReads);
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* Ref.get(tunnelReads), readsAfterDefer + 1);

          // A later evaluation blocked only by the server clears the tunnel poller.
          yield* Ref.set(tunnels, 0);
          yield* Ref.set(
            decision,
            makeServerDecision({ admitted: false, mode: null, blockers: ["active_run"] }),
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

function makeDetachedHandoff(
  overrides: Partial<DetachedBackendHandoff> = {},
): DetachedBackendHandoff {
  return {
    createdAt: 1_000,
    expiresAt: 61_000,
    pid: 4242,
    port: 3773,
    httpBaseUrl: "http://127.0.0.1:3773",
    serverVersion: "1.41.0",
    protocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    targetVersion: "1.42.0",
    ...overrides,
  };
}

class RolloverStartFailure extends Schema.TaggedError<RolloverStartFailure>()(
  "RolloverStartFailure",
  {
    reason: Schema.String,
  },
) {}

describe("makeDetachedBackendRollover", () => {
  it.effect(
    "keeps handoff pending when startPrimary fails and retries cleanly once the old pid is dead",
    () =>
      Effect.gen(function* () {
        const handoff = makeDetachedHandoff();
        const handoffRef = yield* Ref.make(Option.some(handoff));
        let oldPidAlive = true;
        const terminatedPids = yield* Ref.make<Array<number>>([]);
        const startAttempts = yield* Ref.make(0);
        const stopCalls = yield* Ref.make(0);
        const markerRemovals = yield* Ref.make(0);

        const rollover = yield* makeDetachedBackendRollover({
          handoffRef,
          appVersion: "1.42.0",
          isProcessAlive: () => oldPidAlive,
          terminate: (pid) =>
            Ref.update(terminatedPids, (pids) => [...pids, pid]).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  oldPidAlive = false;
                }),
              ),
            ),
          awaitHomeOwnershipRelease: Effect.succeed(true),
          removeIdleMarker: Ref.update(markerRemovals, (n) => n + 1),
          stopPrimary: Ref.update(stopCalls, (n) => n + 1),
          startPrimary: Effect.gen(function* () {
            const attempt = yield* Ref.updateAndGet(startAttempts, (n) => n + 1);
            if (attempt === 1) {
              return yield* new RolloverStartFailure({ reason: "primary start failed" });
            }
          }),
        });

        const firstResult = yield* rollover;
        assert.equal(firstResult, false);
        assert.deepEqual(yield* Ref.get(handoffRef), Option.some(handoff));
        assert.deepEqual(yield* Ref.get(terminatedPids), [handoff.pid]);
        assert.equal(yield* Ref.get(startAttempts), 1);

        const secondResult = yield* rollover;
        assert.equal(secondResult, true);
        assert.deepEqual(yield* Ref.get(handoffRef), Option.none());
        assert.deepEqual(yield* Ref.get(terminatedPids), [handoff.pid]);
        assert.equal(yield* Ref.get(startAttempts), 2);
        assert.equal(yield* Ref.get(stopCalls), 2);
        assert.equal(yield* Ref.get(markerRemovals), 2);
      }),
  );

  it.effect("runs startPrimary only once across concurrent rollover calls", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = makeDetachedHandoff();
        const handoffRef = yield* Ref.make(Option.some(handoff));
        const startEntered = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        const startCalls = yield* Ref.make(0);

        const rollover = yield* makeDetachedBackendRollover({
          handoffRef,
          appVersion: "1.42.0",
          isProcessAlive: () => false,
          terminate: () => Effect.void,
          awaitHomeOwnershipRelease: Effect.succeed(true),
          removeIdleMarker: Effect.void,
          stopPrimary: Effect.void,
          startPrimary: Effect.gen(function* () {
            yield* Ref.update(startCalls, (n) => n + 1);
            yield* Deferred.succeed(startEntered, undefined);
            yield* Deferred.await(releaseStart);
          }),
        });

        const firstFiber = yield* Effect.forkScoped(rollover);
        yield* Deferred.await(startEntered);

        const secondResult = yield* rollover;
        assert.equal(secondResult, false);
        assert.deepEqual(yield* Ref.get(handoffRef), Option.some(handoff));

        yield* Deferred.succeed(releaseStart, undefined);
        const firstResult = yield* Fiber.join(firstFiber);

        assert.equal(firstResult, true);
        assert.equal(yield* Ref.get(startCalls), 1);
        assert.deepEqual(yield* Ref.get(handoffRef), Option.none());
      }),
    ),
  );

  it.effect("keeps handoff pending when home ownership is not released", () =>
    Effect.gen(function* () {
      const handoff = makeDetachedHandoff();
      const handoffRef = yield* Ref.make(Option.some(handoff));
      const startCalls = yield* Ref.make(0);

      const rollover = yield* makeDetachedBackendRollover({
        handoffRef,
        appVersion: "1.42.0",
        isProcessAlive: () => true,
        terminate: () => Effect.void,
        awaitHomeOwnershipRelease: Effect.succeed(false),
        removeIdleMarker: Effect.void,
        stopPrimary: Effect.void,
        startPrimary: Ref.update(startCalls, (n) => n + 1),
      });

      const result = yield* rollover;
      assert.equal(result, false);
      assert.deepEqual(yield* Ref.get(handoffRef), Option.some(handoff));
      assert.equal(yield* Ref.get(startCalls), 0);
    }),
  );
});
