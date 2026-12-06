import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import { exportTurns } from "../export/TurnExport.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

const toJsonLine = (line: unknown): string => JSON.stringify(line);

class ExportTurnsError extends Schema.TaggedError<ExportTurnsError>()("ExportTurnsError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const exportTurnsCommand = Command.make("turns", {
  ...authLocationFlags,
  since: Flag.Int("since").pipe(
    Flag.withDescription(
      "The cursor the previous run printed last; 0 reads everything this machine still keeps.",
    ),
    Flag.withDefault(0),
  ),
  until: Flag.String("until").pipe(
    Flag.withDescription("Only turns that completed by this ISO time."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Print every completed turn of every provider on this machine as JSON lines (thread, turn with token usage, the user's message, tool calls, final message), then the cursor for the next run. Reads the database read-only, whether or not the server runs.",
  ),
  Command.withHandler(
    Effect.fn("cli.export.turns")(
      function* (flags) {
        const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
          quietLogs: true,
        });
        const lines = yield* Effect.gen(function* () {
          const { dbPath } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          if (!(yield* fs.exists(dbPath))) return [{ kind: "cursor", next: flags.since }];
          return yield* exportTurns({
            since: flags.since,
            until: Option.getOrUndefined(flags.until),
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));
        }).pipe(
          Effect.provide(ServerConfig.layer(config)),
          Effect.provideService(References.MinimumLogLevel, "Error"),
        );
        for (const line of lines) yield* Console.log(toJsonLine(line));
      },
      Effect.catch((error) => {
        const detail = `Could not export this machine's turns: ${String(error.message ?? error._tag).split("\n")[0]}`;
        return Console.error(detail).pipe(
          Effect.andThen(Effect.fail(new ExportTurnsError({ detail }))),
        );
      }),
    ),
  ),
);

export const exportCommand = Command.make("export").pipe(
  Command.withDescription("Export this machine's T3 Code data for other tools."),
  Command.withSubcommands([exportTurnsCommand]),
);
