import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import { makeInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");
const DRIVER = ProviderDriverKind.make("codex");

it.effect("queues work that starts while an update waits for in-flight work", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const inFlightStarted = yield* Deferred.make<void>();
    const releaseInFlight = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const inFlight = yield* gate
      .execute(
        INSTANCE_ID,
        DRIVER,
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
        { driver: DRIVER, lockKey: "npm" },
        [INSTANCE_ID],
        Effect.sync(() => log.push("update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const later = yield* gate
      .execute(
        INSTANCE_ID,
        DRIVER,
        Effect.sync(() => log.push("later work ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    yield* Fiber.join(update);
    yield* Fiber.join(later);

    assert.deepStrictEqual(log, ["in-flight work finished", "update ran", "later work ran"]);
  }).pipe(
    Effect.provideService(
      ProviderInstallationGate.ProviderInstallationGate,
      ProviderInstallationGate.make(null),
    ),
  ),
);

it.effect("holds back the driver's work in another server while an update installs", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installing-" });
    const updating = ProviderInstallationGate.make(makeInstallingMarker(directory));
    const other = ProviderInstallationGate.make(makeInstallingMarker(directory));
    const installing = yield* Deferred.make<void>();
    const finishInstall = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const update = yield* updating
      .update(
        { driver: DRIVER, lockKey: "mise:/installs/codex" },
        [INSTANCE_ID],
        Deferred.succeed(installing, undefined).pipe(
          Effect.andThen(Deferred.await(finishInstall)),
          Effect.andThen(Effect.sync(() => log.push("install finished"))),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(installing);
    // The other server cannot name the updater's installation, only the driver it launches.
    const launch = yield* other
      .execute(
        ProviderInstanceId.make("codex_service"),
        DRIVER,
        Effect.sync(() => log.push("same driver launched")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* other.execute(
      ProviderInstanceId.make("opencode"),
      ProviderDriverKind.make("opencode"),
      Effect.sync(() => log.push("other driver launched")),
    );
    yield* updating.execute(
      ProviderInstanceId.make("codex_elsewhere"),
      DRIVER,
      Effect.sync(() => log.push("updating server's other installation launched")),
    );
    yield* Deferred.succeed(finishInstall, undefined);
    yield* Fiber.join(update);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(launch);

    assert.deepStrictEqual(log, [
      "other driver launched",
      "updating server's other installation launched",
      "install finished",
      "same driver launched",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
