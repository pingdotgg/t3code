import { AuthEnvironmentMaintainScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { baseDirFlag } from "./config.ts";
import { formatServiceRpcCause, isServiceRpcError, withServiceRpc } from "./serviceRpc.ts";

class MigrateCommandError extends Schema.TaggedError<MigrateCommandError>()("MigrateCommandError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const mapRpcFailure =
  (fallbackMessage: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isServiceRpcError(cause)
          ? cause
          : new MigrateCommandError({
              message: formatServiceRpcCause(cause, fallbackMessage),
              cause,
            }),
      ),
    );

const jsonFlag = Flag.Boolean("json").pipe(Flag.withDescription("Emit JSON output."));

const statusSubcommand = Command.make("status", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show AK Code / T3 Code migration and data directory status."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope],
        clientLabel: "t3 migrate status",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.status")(function* (rpc) {
        const status = yield* rpc[WS_METHODS.serverGetMigrationStatus]({}).pipe(
          mapRpcFailure("Could not read migration status."),
        );
        if (flags.json) {
          yield* Console.log(encodeJson(status));
          return;
        }
        yield* Console.log(
          [
            `Active track: ${status.activeTrack === "akcode" ? "AK Code" : "T3 Code"}`,
            `Data directory: ${status.baseDir} (${status.dataDirSource})`,
            ...(status.pointerBaseDir ? [`Saved pointer: ${status.pointerBaseDir}`] : []),
            `AK Code CLI alias: ${status.akcodeCliLinked ? "linked" : "not linked"}`,
            ...(status.restartRecommended
              ? ["Restart the app or background service to switch to the saved data directory."]
              : []),
          ].join("\n"),
        );
      }),
    ),
  ),
);

const toAkcodeSubcommand = Command.make("to-akcode", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Migrate this host to AK Code while keeping existing T3 data."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "t3 migrate to-akcode",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.toAkcode")(function* (rpc) {
        const status = yield* rpc[WS_METHODS.serverMigrateTrack]({ track: "akcode" }).pipe(
          mapRpcFailure("Could not migrate this host to AK Code."),
        );
        if (flags.json) {
          yield* Console.log(encodeJson(status));
          return;
        }
        yield* Console.log(
          `Migrated to AK Code using shared data at ${status.baseDir}. Official auto-updates are disabled so AK Code stays active.`,
        );
      }),
    ),
  ),
);

const toT3codeSubcommand = Command.make("to-t3code", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Migrate this host back to official T3 Code."),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "t3 migrate to-t3code",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.toT3code")(function* (rpc) {
        const status = yield* rpc[WS_METHODS.serverMigrateTrack]({ track: "t3code" }).pipe(
          mapRpcFailure("Could not migrate this host back to T3 Code."),
        );
        if (flags.json) {
          yield* Console.log(encodeJson(status));
          return;
        }
        yield* Console.log(
          `Migrated back to T3 Code. Your shared data at ${status.baseDir} is preserved.`,
        );
      }),
    ),
  ),
);

const dataDirSubcommand = Command.make("data-dir", {
  destination: Argument.String("path").pipe(
    Argument.withDescription("New absolute path for the data directory (created if missing)."),
    Argument.optional,
  ),
  reset: Flag.Boolean("reset").pipe(
    Flag.withDescription("Reset saved data directory pointer back to ~/.t3."),
  ),
  noCopy: Flag.Boolean("no-copy").pipe(
    Flag.withDescription("Save the new location without copying existing userdata."),
  ),
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Move and save the T3/AK Code data directory to another drive or folder.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthEnvironmentMaintainScope],
        clientLabel: "t3 migrate data-dir",
        quietLogs: flags.json,
      },
      Effect.fn("cli.migrate.dataDir")(function* (rpc) {
        const target = Option.getOrUndefined(flags.destination);
        const result = yield* rpc[WS_METHODS.serverMoveDataDirectory](
          flags.reset
            ? { resetToDefault: true }
            : {
                ...(target !== undefined ? { targetBaseDir: target } : {}),
                copyExisting: !flags.noCopy,
              },
        ).pipe(mapRpcFailure("Could not move the data directory."));
        if (flags.json) {
          yield* Console.log(encodeJson(result));
          return;
        }
        yield* Console.log(
          flags.reset
            ? `Reset data directory to ${result.destinationBaseDir}. Restart the app or service to apply.`
            : `Saved data directory ${result.destinationBaseDir} (${result.copiedEntries} items copied). Restart the app or service to switch to it.`,
        );
      }),
    ),
  ),
);

export const migrateCommand = Command.make("migrate").pipe(
  Command.withDescription(
    "Migrate between T3 Code and AK Code or move the shared data directory to another drive.",
  ),
  Command.withSubcommands([
    statusSubcommand,
    toAkcodeSubcommand,
    toT3codeSubcommand,
    dataDirSubcommand,
  ]),
);
