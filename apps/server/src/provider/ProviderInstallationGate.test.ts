import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";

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
        { driver: DRIVER },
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
        { driver: DRIVER, lockKey: "npm-global" },
        [INSTANCE_ID],
        Effect.sync(() => log.push("update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const later = yield* gate
      .execute(
        INSTANCE_ID,
        { driver: DRIVER },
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

const MISE_LOCK_KEY = "mise:/installs/codex";
const maintenance = (
  capabilities: Partial<ProviderMaintenanceCapabilities>,
): Effect.Effect<ProviderMaintenanceCapabilities> =>
  Effect.succeed({ provider: DRIVER, packageName: null, update: null, ...capabilities });
const updateCommand = (lockKey: string) => ({
  command: "update",
  executable: "update",
  args: [],
  lockKey,
});

it.effect("holds back another server's launches that could run the CLI an update installs", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installing-" });
    const updating = ProviderInstallationGate.make(makeInstallingMarker(directory));
    const other = ProviderInstallationGate.make(makeInstallingMarker(directory));
    const installing = yield* Deferred.make<void>();
    const finishInstall = yield* Deferred.make<void>();
    const log: Array<string> = [];
    const launch = (
      gate: typeof other,
      name: string,
      driver: ProviderDriverKind,
      capabilities?: Effect.Effect<ProviderMaintenanceCapabilities>,
    ) =>
      gate.execute(
        ProviderInstanceId.make(name.replace(/[^a-z]/g, "_")),
        { driver, maintenance: capabilities },
        Effect.sync(() => log.push(name)),
      );

    const update = yield* updating
      .update(
        { driver: DRIVER, lockKey: MISE_LOCK_KEY },
        [INSTANCE_ID],
        Deferred.succeed(installing, undefined).pipe(
          Effect.andThen(Deferred.await(finishInstall)),
          Effect.andThen(Effect.sync(() => log.push("install finished"))),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(installing);
    // Launches that could run the CLI being replaced, started first, finish last.
    const waiting = yield* Effect.all(
      [
        launch(
          other,
          "same installation",
          DRIVER,
          maintenance({ update: updateCommand(MISE_LOCK_KEY) }),
        ),
        // Without mise on PATH this server cannot prove the owner the updating server proved.
        launch(
          other,
          "unproven owner",
          DRIVER,
          maintenance({ installPath: "/installs/codex/1.0.0" }),
        ),
        launch(other, "unknown installation", DRIVER),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* launch(other, "other driver", ProviderDriverKind.make("opencode"));
    yield* launch(
      other,
      "other installer",
      DRIVER,
      maintenance({ update: updateCommand("npm-global") }),
    );
    yield* launch(other, "external runtime", DRIVER, maintenance({ externalRuntime: true }));
    yield* launch(
      other,
      "managed runtime",
      DRIVER,
      maintenance({ managedUpdate: { lockKey: "managed", run: () => Effect.void } }),
    );
    yield* launch(updating, "updating server's other installation", DRIVER);
    yield* Deferred.succeed(finishInstall, undefined);
    yield* Fiber.join(update);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(waiting);

    assert.deepStrictEqual(log, [
      "other driver",
      "other installer",
      "external runtime",
      "managed runtime",
      "updating server's other installation",
      "install finished",
      "same installation",
      "unproven owner",
      "unknown installation",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
