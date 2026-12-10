import { AuthDiagnosticsReadScope, LaunchFenceStatus } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

const yesNo = (value: boolean) => (value ? "yes" : "no");
const encodeStatus = Schema.encodeEffect(Schema.fromJsonString(LaunchFenceStatus, { space: 2 }));

function formatStatus(status: LaunchFenceStatus): string {
  const { location, hold, protectedWork: work } = status;
  const record = hold?.record;
  return [
    `Launch fence is ${hold?.state ?? "open"}`,
    `New launches blocked: ${yesNo(hold !== null)}`,
    `Account: ${location.account}`,
    `Fence directory: ${location.dir}`,
    `Read at: ${status.readAt}`,
    `Update enforcement enabled: ${yesNo(status.enforced)}`,
    ...(record === undefined
      ? []
      : [
          `Hold ID: ${record.id}`,
          `Operator: ${record.operator}`,
          `Reason: ${record.reason}`,
          `Closed at: ${record.closed_at}`,
          `Expires at: ${record.expires_at}`,
          ...(record.renewed_at === undefined ? [] : [`Renewed at: ${record.renewed_at}`]),
        ]),
    ...(hold?.reason === undefined ? [] : [`Read error: ${hold.reason}`]),
    `Working threads: ${work.workingThreads}`,
    `Running parts: ${work.runningParts}`,
    `Queued runs: ${work.queuedRuns}`,
    `Owed wakes: ${work.owedWakes}`,
    `Scheduled tasks due: ${work.scheduledTasksDue}`,
    `Pull request watches: ${work.pullRequestWatches}`,
    `Held runs: ${work.heldRuns}`,
    `Protected work unreadable: ${yesNo(work.unreadable)}`,
    `Protected work quiet: ${yesNo(work.quiet)}`,
    `Update allowed: ${yesNo(status.okToUpdate)}`,
  ].join("\n");
}

const readStatus = Effect.fn("cli.fence.readStatus")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly json: boolean;
}) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    prepareDirectories: false,
    quietLogs: flags.json,
  });
  const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(running)) return null;

  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(config.dbPath))) return null;

  // The session needs the running server's auth store. CLI database setup can migrate and clean up the profile.
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerEnvironment.layerIdentity,
        ServerSecretStore.layer,
        ManagedPolicy.layer,
        NodeSqliteClient.layer({ filename: config.dbPath, writerWorker: true }),
      ),
    ),
    Layer.provide(ServerConfig.layer(config)),
  );
  return yield* RunningServer.serverClient(running.value.origin, [AuthDiagnosticsReadScope]).pipe(
    Effect.flatMap((client) => client.launchFence.status({ headers: {} })),
    Effect.provide(layerAuth),
    Effect.timeout("5 seconds"),
    Effect.scoped,
  );
});

export const fenceStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit the server's status as JSON."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Check the running server's launch fence and protected work."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const status = yield* readStatus(flags).pipe(
        Effect.provideService(References.MinimumLogLevel, flags.json ? "Error" : "Warning"),
        Effect.orElseSucceed(() => null),
      );
      if (status === null) {
        yield* Console.error("Could not read launch fence status from the running RuCode server.");
      } else {
        yield* Console.log(flags.json ? yield* encodeStatus(status) : formatStatus(status));
      }
      process.exitCode = status === null ? 2 : status.okToUpdate ? 0 : 1;
    }),
  ),
);
