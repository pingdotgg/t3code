import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import { fileInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");
const MISSING_CLI_ID = ProviderInstanceId.make("codexMissing");
const OTHER_BUN_ID = ProviderInstanceId.make("codexOtherBun");
const UNRELATED_ID = ProviderInstanceId.make("claudeAgent");
const NO_UPDATER_ID = ProviderInstanceId.make("codexNoUpdater");
const PI = ProviderDriverKind.make("pi");
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

const bunInstall = (commandPath: string) => ({
  ...makeProviderMaintenanceCapabilities({
    provider: PI,
    packageName: PI_PACKAGE,
    updateExecutable: "bun",
    updateArgs: ["i", "-g", `${PI_PACKAGE}@latest`],
    updateLockKey: "bun-global",
  }),
  commandPath,
});

it.effect("queues work that starts while an update waits for in-flight work", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const inFlightStarted = yield* Deferred.make<void>();
    const releaseInFlight = yield* Deferred.make<void>();
    const clearingWait = yield* Deferred.make<void>();
    const finishClear = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const inFlight = yield* gate
      .execute(
        INSTANCE_ID,
        Deferred.succeed(inFlightStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInFlight)),
          Effect.andThen(Effect.sync(() => log.push("in-flight work finished"))),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(inFlightStarted);
    // Starting immediately runs each fiber until it blocks: the update while draining in-flight
    // work, by which point it holds the turnstile, and later work at the gate.
    const update = yield* gate
      .update(
        [INSTANCE_ID],
        Effect.sync(() => log.push("update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const later = yield* gate
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("later work ran")),
        undefined,
        (waiting) =>
          waiting
            ? Effect.sync(() => log.push("waiting"))
            : Effect.gen(function* () {
                log.push("released");
                yield* Deferred.succeed(clearingWait, undefined);
                yield* Deferred.await(finishClear);
              }),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    assert.deepStrictEqual(log, ["waiting"]);
    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    yield* Fiber.join(update);
    yield* Deferred.await(clearingWait);
    const nextUpdate = yield* gate
      .update(
        [INSTANCE_ID],
        Effect.sync(() => log.push("next update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(finishClear, undefined);
    yield* Fiber.join(later);
    yield* Fiber.join(nextUpdate);

    assert.deepStrictEqual(log, [
      "waiting",
      "in-flight work finished",
      "update ran",
      "released",
      "later work ran",
      "next update ran",
    ]);
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("waits while another server on the machine replaces the installation it launches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    // The lock files another server process would see.
    const marker = fileInstallingMarker(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installing-" }),
    );
    const otherServer = ProviderInstallationGate.make(marker);
    const thisServer = ProviderInstallationGate.make(marker);
    const installation = ProviderInstallationGate.installingIdentity(
      bunInstall("/opt/a/.bun/bin/pi"),
    );
    const launched = new Map([
      [
        INSTANCE_ID,
        ProviderInstallationGate.launchedInstallation(bunInstall("/opt/a/.bun/bin/pi")),
      ],
      // Its CLI moved aside mid-install, so a version probe fails and names no package.
      [
        MISSING_CLI_ID,
        ProviderInstallationGate.launchedInstallation(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: PI, packageName: null }),
        ),
      ],
      [
        OTHER_BUN_ID,
        ProviderInstallationGate.launchedInstallation(bunInstall("/opt/b/.bun/bin/pi")),
      ],
      // This server's PATH lacks bun, so it cannot update the same command itself.
      [
        NO_UPDATER_ID,
        ProviderInstallationGate.launchedInstallation({
          ...makeManualOnlyProviderMaintenanceCapabilities({
            provider: PI,
            packageName: PI_PACKAGE,
          }),
          installPath: "/opt/a/.bun/bin/pi",
          commandPath: "/opt/a/.bun/bin/pi",
        }),
      ],
    ]);
    yield* thisServer.setInstallationResolver((instanceId) =>
      Effect.succeed(launched.get(instanceId) ?? null),
    );
    const installing = yield* Deferred.make<void>();
    const finishInstall = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const update = yield* otherServer
      .update(
        [INSTANCE_ID],
        Deferred.succeed(installing, undefined).pipe(
          Effect.andThen(Deferred.await(finishInstall)),
          Effect.andThen(Effect.sync(() => log.push("install finished"))),
        ),
        installation,
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(installing);
    const waits: Array<[ProviderInstanceId, boolean]> = [];
    const launch = (instanceId: ProviderInstanceId) =>
      thisServer
        .execute(
          instanceId,
          Effect.sync(() => log.push(instanceId)),
          undefined,
          (waiting) => Effect.sync(() => waits.push([instanceId, waiting])),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const affected = [INSTANCE_ID, MISSING_CLI_ID, NO_UPDATER_ID];
    const waiting = yield* Effect.forEach(affected, launch);
    const unaffected = yield* Effect.forEach([OTHER_BUN_ID, UNRELATED_ID], launch);
    yield* Fiber.joinAll(unaffected);
    yield* TestClock.adjust("1 second");
    assert.sameMembers(log, [OTHER_BUN_ID, UNRELATED_ID]);
    assert.sameDeepMembers(
      waits.splice(0),
      affected.map((id) => [id, true]),
    );

    yield* Deferred.succeed(finishInstall, undefined);
    yield* Fiber.join(update);
    yield* TestClock.adjust("1 second");
    yield* Fiber.joinAll(waiting);
    assert.sameDeepMembers(
      waits,
      affected.map((id) => [id, false]),
    );
    assert.strictEqual(log[2], "install finished");
    assert.sameMembers(log.slice(3), [INSTANCE_ID, MISSING_CLI_ID, NO_UPDATER_ID]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("releases the gate on drain timeout and never times out a started install", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const sessionScope = yield* Scope.make();
    const requestIdleRelease = yield* Deferred.make<void>();
    const sessionClosed = yield* Deferred.make<void>();
    yield* gate.execute(INSTANCE_ID, Effect.void, {
      scope: sessionScope,
      requestIdleRelease,
      closed: sessionClosed,
    });

    const timedOut = yield* gate
      .update([INSTANCE_ID], Effect.succeed("ran"), null, {
        drainTimeout: "5 seconds",
        onTimeout: Effect.succeed("timed-out"),
      })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const waits: Array<boolean> = [];
    const queued = yield* gate
      .execute(INSTANCE_ID, Effect.succeed("later"), undefined, (waiting) =>
        Effect.sync(() => waits.push(waiting)),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    assert.deepStrictEqual(waits, [true]);
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Fiber.join(timedOut), "timed-out");
    assert.strictEqual(yield* Fiber.join(queued), "later");
    assert.deepStrictEqual(waits, [true, false]);

    yield* Scope.close(sessionScope, yield* Effect.exit(Effect.void));
    yield* Deferred.succeed(sessionClosed, undefined);
    const install = yield* gate
      .update([INSTANCE_ID], Effect.sleep("1 minute").pipe(Effect.as("installed")), null, {
        drainTimeout: "5 seconds",
        onTimeout: Effect.succeed("timed-out"),
      })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(install), "installed");
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("a launch cannot overtake a queued update as the previous update releases", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const scope = yield* Effect.scope;
    const log: Array<string> = [];
    const second = yield* gate.update(
      [INSTANCE_ID],
      gate
        .update(
          [INSTANCE_ID],
          Effect.sync(() => log.push("update")),
        )
        .pipe(Effect.forkIn(scope, { startImmediately: true })),
    );
    yield* gate.execute(
      INSTANCE_ID,
      Effect.sync(() => log.push("launch")),
      undefined,
      (waiting) => Effect.sync(() => log.push(waiting ? "waiting" : "released")),
    );
    yield* Fiber.join(second);
    assert.deepStrictEqual(log, ["waiting", "update", "released", "launch"]);
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);
