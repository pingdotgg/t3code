import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag, GlobalFlag } from "effect/cli";

import { projectLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import { DatabaseMissingError } from "../../persistence/DatabaseMaintenance.ts";
import {
  DEFAULT_WORKER_THREAD_IDLE_DAYS,
  planWorkerThreadPrune,
  prunePlannedThreads,
  withPruneOwnershipFence,
  WORKER_CONTENT_TABLES,
  type WorkerContentRows,
} from "./workerThreadPrune.ts";

const IdleDaysSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const formatMiB = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

const formatRows = (rows: WorkerContentRows) =>
  WORKER_CONTENT_TABLES.map((table) => `  ${table}: ${rows[table]}`).join("\n");

const runPruneWorkerThreads = Effect.fn("runPruneWorkerThreads")(function* (options: {
  readonly dryRun: boolean;
  readonly idleDays: number;
  readonly requireLiveServer: boolean;
  readonly serverRuntimeStatePath: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  // A running server writes at the same time; wait out its short transactions as it waits out ours.
  yield* sql`PRAGMA busy_timeout = 5000`;
  if (options.dryRun) {
    const plan = yield* planWorkerThreadPrune({ idleDays: options.idleDays });
    yield* Console.log(
      `Worker threads idle ${plan.idleDays} days with content: ${plan.threadIds.length} of ${plan.workerThreadCount} worker threads; ${plan.keptThreadCount} more kept for recovery, holds, schedules, a child or a fork.\n${formatRows(plan.rows)}\nRow data: ${formatMiB(plan.rowBytes)}; indexes free more.`,
    );
    yield* Console.log("Dry run: nothing changed.");
    return;
  }

  yield* withPruneOwnershipFence(
    {
      serverRuntimeStatePath: options.serverRuntimeStatePath,
      requireLiveServer: options.requireLiveServer,
    },
    ({ beforeEachTransaction }) =>
      Effect.gen(function* () {
        const plan = yield* planWorkerThreadPrune({ idleDays: options.idleDays });
        yield* Console.log(
          `Worker threads idle ${plan.idleDays} days with content: ${plan.threadIds.length} of ${plan.workerThreadCount} worker threads; ${plan.keptThreadCount} more kept for recovery, holds, schedules, a child or a fork.\n${formatRows(plan.rows)}\nRow data: ${formatMiB(plan.rowBytes)}; indexes free more.`,
        );
        if (plan.threadIds.length === 0) {
          yield* Console.log("Nothing to delete.");
          return;
        }
        const result = yield* prunePlannedThreads(plan, beforeEachTransaction);
        yield* Console.log(
          `Deleted and sealed the content of ${result.prunedThreadCount} threads${
            result.skippedThreadCount > 0
              ? `; kept ${result.skippedThreadCount} that became active or needed again`
              : ""
          }.\n${formatRows(result.rows)}\nUsed space: ${formatMiB(result.usedBytesBefore)} -> ${formatMiB(result.usedBytesAfter)}. ${
            result.incrementalVacuum
              ? "A running server returns the freed pages to disk over the next hours."
              : "Later writes reuse the freed pages; the file shrinks only when `t3 doctor` reclaims database space."
          }`,
        );
      }),
  );
});

export const pruneWorkerThreadsCommand = Command.make("prune-worker-threads", {
  ...projectLocationFlags,
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Report what would be deleted without changing anything."),
    Flag.withDefault(false),
  ),
  idleDays: Flag.Int("idle-days").pipe(
    Flag.withSchema(IdleDaysSchema),
    Flag.withDescription(
      `Minimum idle days before a T3-controlled worker thread is eligible for pruning (default ${DEFAULT_WORKER_THREAD_IDLE_DAYS}, minimum 1).`,
    ),
    Flag.withDefault(DEFAULT_WORKER_THREAD_IDLE_DAYS),
  ),
  requireLiveServer: Flag.Boolean("require-live-server").pipe(
    Flag.withDescription(
      "Require a live Slice-1 server holding the state directory lock; abort loudly instead of pruning offline.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    `Delete and permanently seal the messages and turn items of T3-controlled worker threads idle for --idle-days (default ${DEFAULT_WORKER_THREAD_IDLE_DAYS}). Keeps the threads, their runs, pull request links and parent links. Deletes and seals each thread in its own short transaction after rechecking holds, recovery, schedules, children, and forks.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(config.dbPath))) {
        return yield* new DatabaseMissingError({ path: config.dbPath });
      }
      yield* runPruneWorkerThreads({
        dryRun: flags.dryRun,
        idleDays: flags.idleDays,
        requireLiveServer: flags.requireLiveServer,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
      }).pipe(
        Effect.provide(
          NodeSqliteClient.layer({
            filename: config.dbPath,
            ...(flags.dryRun ? { readonly: true } : {}),
          }),
        ),
      );
    }),
  ),
);
