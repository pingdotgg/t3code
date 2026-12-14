import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");
const MISSING_CLI_ID = ProviderInstanceId.make("codexMissing");
const UNPROVEN_ID = ProviderInstanceId.make("codexUnproven");
const OTHER_BUN_ID = ProviderInstanceId.make("codexOtherBun");
const UNRELATED_ID = ProviderInstanceId.make("claudeAgent");
const OPENCODE = ProviderDriverKind.make("opencode");
const OPENCODE_PACKAGE = "@opencode/cli";
const INSTALLED_AT = "/opt/a/.bun/bin/opencode";

const bunInstall = (commandPath: string) => ({
  ...makeProviderMaintenanceCapabilities({
    provider: OPENCODE,
    packageName: OPENCODE_PACKAGE,
    updateExecutable: "bun",
    updateArgs: ["i", "-g", `${OPENCODE_PACKAGE}@latest`],
    updateLockKey: "bun-global",
  }),
  commandPath,
});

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

it.effect("waits while another server on the machine replaces the installation it launches", () =>
  Effect.gen(function* () {
    const held = new Set<string>();
    const marker: ProviderInstallationGate.InstallingMarker = {
      isInstalling: ({ provider, location }) =>
        Effect.sync(() =>
          location === null
            ? Array.from(held).some((key) => key.startsWith(`${provider}\0`))
            : held.has(`${provider}\0${location}`),
        ),
      hold: ({ provider, location }) =>
        Effect.acquireRelease(
          Effect.sync(() => held.add(`${provider}\0${location}`)),
          () => Effect.sync(() => held.delete(`${provider}\0${location}`)),
        ).pipe(Effect.asVoid),
    };
    const otherServer = ProviderInstallationGate.make(marker);
    const thisServer = ProviderInstallationGate.make(marker);
    const installation = ProviderInstallationGate.installingIdentity(bunInstall(INSTALLED_AT));
    const launched = new Map([
      [INSTANCE_ID, ProviderInstallationGate.launchedInstallation(bunInstall(INSTALLED_AT))],
      // Its CLI moved aside mid-install, so its version probe fails and names no package.
      [
        MISSING_CLI_ID,
        ProviderInstallationGate.launchedInstallation(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: OPENCODE, packageName: null }),
        ),
      ],
      // Mid-install this server cannot prove who installed the same command, but still runs it.
      [
        UNPROVEN_ID,
        ProviderInstallationGate.launchedInstallation({
          ...makeManualOnlyProviderMaintenanceCapabilities({
            provider: OPENCODE,
            packageName: OPENCODE_PACKAGE,
            installPath: "/opt/a/.bun/install/global/node_modules/@opencode/cli/bin/opencode",
          }),
          commandPath: INSTALLED_AT,
        }),
      ],
      [
        OTHER_BUN_ID,
        ProviderInstallationGate.launchedInstallation(bunInstall("/opt/b/.bun/bin/opencode")),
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
    const launch = (instanceId: ProviderInstanceId) =>
      thisServer
        .execute(
          instanceId,
          Effect.sync(() => log.push(instanceId)),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const waiting = yield* Effect.forEach([INSTANCE_ID, MISSING_CLI_ID, UNPROVEN_ID], launch);
    const unaffected = yield* Effect.forEach([OTHER_BUN_ID, UNRELATED_ID], launch);
    yield* Fiber.joinAll(unaffected);
    yield* TestClock.adjust("1 second");
    assert.sameMembers(log, [OTHER_BUN_ID, UNRELATED_ID]);

    yield* Deferred.succeed(finishInstall, undefined);
    yield* Fiber.join(update);
    yield* TestClock.adjust("1 second");
    yield* Fiber.joinAll(waiting);
    assert.strictEqual(log[2], "install finished");
    assert.sameMembers(log.slice(3), [INSTANCE_ID, MISSING_CLI_ID, UNPROVEN_ID]);
  }),
);

it.effect("an installing marker is visible to other processes only while held", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installing-" });
    const marker = ProviderInstallationGate.fileInstallingMarker(directory);
    const installation = { provider: OPENCODE, location: INSTALLED_AT };
    const anywhere = { provider: OPENCODE, location: null };
    assert.isFalse(yield* marker.isInstalling(anywhere));
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* marker.hold(installation);
        assert.isTrue(yield* marker.isInstalling(installation));
        assert.isTrue(yield* marker.isInstalling(anywhere));
        assert.isFalse(
          yield* marker.isInstalling({ ...installation, location: "/opt/b/.bun/bin/opencode" }),
        );
        assert.isFalse(yield* marker.isInstalling({ provider: "pi", location: null }));
      }),
    );
    assert.isFalse(yield* marker.isInstalling(installation));
    assert.isFalse(yield* marker.isInstalling(anywhere));
  }).pipe(Effect.provide(NodeServices.layer)),
);
