import { BwsAccessToken } from "@t3tools/secret-provider-bws/server/driver";
import * as Redacted from "effect/Redacted";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PosixProbeTimeoutStart } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import packageJson from "../package.json" with { type: "json" };
import { pointServicePathAtRuntime, resolveLauncherPath } from "./cloud/pinnedRuntime.ts";
import * as ServerConfig from "./config.ts";
import { fixPath } from "./os-jank.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";

const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    // Before anything opens the database: one server per T3 home.
    const ownership = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
    yield* ServerOwnership.claimServerOwnerMachine(config.serverRuntimeStatePath);

    const environment = yield* HostProcess.Environment;
    const bwsToken = environment.BWS_ACCESS_TOKEN;
    // Only the BWS child needs the machine account token. Agent and terminal children inherit the host environment.
    delete environment.BWS_ACCESS_TOKEN;

    // fixPath rewrites PATH, so pin the launcher the shell chose before it does.
    const invokedAs = (yield* resolveLauncherPath) ?? (yield* HostProcess.InvokedAs);
    // Before fixPath: its login shell probe inherits PATH.
    yield* pointServicePathAtRuntime(config.baseDir, packageJson.version);
    // The login shell runs while the application's modules load. Nothing in the application may be
    // built before both finish: its services copy the environment.
    const modulesLoaded = yield* Deferred.make<void>();
    const [, { layerApplication }] = yield* Effect.all(
      [
        fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared }).pipe(
          Effect.provideService(PosixProbeTimeoutStart, Deferred.await(modulesLoaded)),
        ),
        Effect.promise(() => import("./server.ts")).pipe(
          Effect.tap(() => Deferred.succeed(modulesLoaded, undefined)),
        ),
      ],
      { concurrency: 2 },
    );
    return layerApplication.pipe(
      Layer.provide(
        Layer.succeed(BwsAccessToken, bwsToken === undefined ? undefined : Redacted.make(bwsToken)),
      ),
      Layer.provide(Layer.succeed(HostProcess.InvokedAs, invokedAs)),
      Layer.provide(Layer.succeed(ServerOwnership.ServerOwnership, ownership)),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));

export const runServer = Layer.launch(
  layerServer.pipe(
    // For the application's layers whose spawner requirement is not met by one of them.
    Layer.provide(ProcessLauncher.layerServer.pipe(Layer.provide(SpawnWorker.layerServer))),
  ),
);
