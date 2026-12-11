import * as Effect from "effect/Effect";
import type * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";

import { awaitServiceLauncherStop } from "./cloud/serviceLauncherClient.ts";
import * as ServerConfig from "./config.ts";
import { stopOnLauncherLoss } from "./launcherWatch.ts";
import * as DatabaseMaintenance from "./persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as AutomaticPort from "./cli/automaticPort.ts";
import { type CliServerFlags, resolveServerConfig } from "./cli/config.ts";

// Untraced: a span that lasts the whole process would parent everything the server does.
export const runServerWithLogLevel = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  logLevel: Option.Option<LogLevel.LogLevel>,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // Before config resolution, which claims a port and creates directories.
  const { runServer } = yield* Effect.promise(() => import("./server.ts"));
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const config = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
  const run = Effect.raceFirst(
    runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, config)),
    awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
  ).pipe(
    // Settings' Reclaim stops the server; repair once the database is closed, before the restart.
    Effect.ensuring(
      DatabaseMaintenance.runRequestedReclaim(config.dbPath).pipe(
        Effect.provide(DatabaseMaintenance.layer),
      ),
    ),
  );
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) return yield* run;
  return yield* stopOnLauncherLoss(run);
});

/** Fast path for desktop backend launches (`--bootstrap-fd`) without loading the full CLI command tree. */
export const runDesktopBootstrapServer = Effect.fnUntraced(function* (input: {
  readonly bootstrapFd: number;
  readonly devUrl: Option.Option<URL>;
}) {
  return yield* runServerWithLogLevel(
    {
      mode: Option.none(),
      port: Option.none(),
      host: Option.none(),
      baseDir: Option.none(),
      cwd: Option.none(),
      devUrl: input.devUrl,
      noBrowser: Option.none(),
      bootstrapFd: Option.some(input.bootstrapFd),
      autoBootstrapProjectFromCwd: Option.none(),
      logWebSocketEvents: Option.none(),
      tailscaleServeEnabled: Option.none(),
      tailscaleServePort: Option.none(),
      lan: Option.none(),
    },
    Option.none(),
    { rejectRunningServer: true },
  );
});
