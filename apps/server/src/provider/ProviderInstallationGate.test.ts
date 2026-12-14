import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");
const OTHER_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");
const NPM_GLOBAL = "npm-global:/usr/local";

it.effect("queues work that starts while an update waits for in-flight work", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const inFlightStarted = yield* Deferred.make<void>();
    const releaseInFlight = yield* Deferred.make<void>();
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
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    yield* Fiber.join(update);
    yield* Fiber.join(later);

    assert.deepStrictEqual(log, ["in-flight work finished", "update ran", "later work ran"]);
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("waits while another server on the machine updates the same installation", () =>
  Effect.gen(function* () {
    const held = new Set<string>();
    const marker: ProviderInstallationGate.InstallingMarker = {
      isInstalling: (installation) => Effect.sync(() => held.has(installation)),
      hold: (installation) =>
        Effect.acquireRelease(
          Effect.sync(() => held.add(installation)),
          () => Effect.sync(() => held.delete(installation)),
        ).pipe(Effect.asVoid),
    };
    const otherServer = ProviderInstallationGate.make(marker);
    const thisServer = ProviderInstallationGate.make(marker);
    // Started during the install, its cached lookup finds no CLI; only a fresh one names it.
    const startedServer = ProviderInstallationGate.make(marker);
    yield* startedServer.setInstallationResolver((_instanceId, { fresh }) =>
      Effect.succeed(fresh ? NPM_GLOBAL : undefined),
    );
    yield* thisServer.setInstallationResolver((instanceId) =>
      Effect.succeed(instanceId === INSTANCE_ID ? NPM_GLOBAL : null),
    );
    yield* thisServer.execute(INSTANCE_ID, Effect.void);
    // Mid-install the CLI can resolve as not installed; the gate keeps its last installation.
    yield* thisServer.setInstallationResolver(() => Effect.undefined);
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
        NPM_GLOBAL,
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(installing);
    const session = yield* thisServer
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("session started")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const started = yield* startedServer
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("started server's session started")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const unrelated = yield* thisServer
      .execute(
        OTHER_INSTANCE_ID,
        Effect.sync(() => log.push("unrelated session started")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Fiber.join(unrelated);
    yield* TestClock.adjust("1 second");
    assert.deepStrictEqual(log, ["unrelated session started"]);

    yield* Deferred.succeed(finishInstall, undefined);
    yield* Fiber.join(update);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(session);
    yield* Fiber.join(started);
    assert.deepStrictEqual(log.slice(0, 2), ["unrelated session started", "install finished"]);
    assert.sameMembers(log.slice(2), ["session started", "started server's session started"]);

    // Moved to a CLI T3 does not update, the instance forgets its old installation, even when the
    // new CLI is later briefly not found.
    yield* thisServer.setInstallationResolver(() => Effect.succeed(null));
    yield* thisServer.execute(INSTANCE_ID, Effect.void);
    yield* thisServer.setInstallationResolver(() => Effect.undefined);
    const reinstalling = yield* Deferred.make<void>();
    const finishReinstall = yield* Deferred.make<void>();
    const reinstall = yield* otherServer
      .update(
        [INSTANCE_ID],
        Deferred.succeed(reinstalling, undefined).pipe(
          Effect.andThen(Deferred.await(finishReinstall)),
        ),
        NPM_GLOBAL,
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(reinstalling);
    yield* thisServer
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("moved session started")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    assert.include(log, "moved session started");
    yield* Deferred.succeed(finishReinstall, undefined);
    yield* Fiber.join(reinstall);
  }),
);

it.effect("an installing marker is visible to other processes only while held", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installing-" });
    const marker = ProviderInstallationGate.fileInstallingMarker(directory);
    assert.isFalse(yield* marker.isInstalling(NPM_GLOBAL));
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* marker.hold(NPM_GLOBAL);
        assert.isTrue(yield* marker.isInstalling(NPM_GLOBAL));
        assert.isFalse(yield* marker.isInstalling("homebrew"));
      }),
    );
    assert.isFalse(yield* marker.isInstalling(NPM_GLOBAL));
  }).pipe(Effect.provide(NodeServices.layer)),
);
