// Inspired by stablyai/orca (https://github.com/stablyai/orca), MIT License.
import {
  DoctorCheckCategory,
  DoctorReport,
  type DoctorRunInput,
} from "@t3tools/contracts/environmentDoctor";
import { DATABASE_COMPACTION_RECOMMENDED_BYTES } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";

import * as BootService from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as Doctor from "../doctor/EnvironmentDoctorService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { readServerSettingsFileReport } from "../serverSettings.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";

const formatBytes = DatabaseMaintenance.formatDatabaseBytes;

const formatElapsed = (nanos: bigint) => {
  const seconds = Number(nanos / 1_000_000_000n);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

const COMPACT_STEP_LABELS: Record<DatabaseMaintenance.DatabaseCompactStep, string> = {
  "prune-events": "Removing superseded events",
  vacuum: "Rewriting the database file",
  "rebuild-search": "Rebuilding the search index",
  checkpoint: "Flushing the write-ahead log",
};

// Holding the server lock refuses a server launched mid-repair, such as one started over SSH.
// Lock only: acquireServerOwnership would also refuse the older service doctor just stopped.
const lockServerHome = Effect.fn("runDoctor.lockServerHome")(function* (paths: {
  readonly dbPath: string;
  readonly serverRuntimeStatePath: string;
}) {
  yield* ServerOwnership.holdServerOwnershipLock(paths.serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: Effect.fn("runDoctor.nameServerHolder")(function* (cause) {
        const owner = yield* readPersistedServerRuntimeState(paths.serverRuntimeStatePath).pipe(
          Effect.map(Option.filter((state) => isProcessAlive(state.pid))),
          Effect.orElseSucceed(() => Option.none()),
        );
        return yield* new DatabaseMaintenance.DatabaseInUseError({
          path: paths.dbPath,
          cause,
          ...(Option.isSome(owner) && {
            pid: owner.value.pid,
            serviceManaged: owner.value.serviceManaged === true,
          }),
        });
      }),
    }),
  );
});

// A closed terminal or dropped SSH session sends SIGHUP, which kills the process without finalizers.
// Interrupt as SIGTERM does instead, so the stopped service starts again.
const interruptOnHangup = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const onSighup = () => void process.emit("SIGTERM");
      process.on("SIGHUP", onSighup);
      return onSighup;
    }),
    () => effect,
    (onSighup) => Effect.sync(() => process.removeListener("SIGHUP", onSighup)),
  );

// The server only logs this and runs on defaults, which hides every custom provider.
const reportSettingsFile = Effect.fn("runDoctor.reportSettingsFile")(function* () {
  const report = yield* readServerSettingsFileReport;
  if (Option.isNone(report)) return;
  if (report.value._tag === "Unreadable") {
    yield* Console.log(
      `Cannot read settings file (${report.value.reason}): ${report.value.settingsPath}`,
    );
    return;
  }
  if (report.value._tag === "Rejected") {
    yield* Console.log(
      `Settings file rejected: ${report.value.settingsPath}\n  T3 Code is using default settings and cannot save changes until this file is fixed:\n  ${report.value.reason.replaceAll("\n", "\n  ")}`,
    );
    return;
  }
  yield* Console.log(
    `Settings file skipped invalid provider instance keys: ${report.value.settingsPath}\n  T3 Code loaded the other settings and skipped:\n  ${report.value.skippedProviderInstanceIds.join("\n  ")}`,
  );
});

export const runDoctor = Effect.fn("runDoctor")(function* (
  paths: { readonly dbPath: string; readonly serverRuntimeStatePath: string },
  options: { readonly fix: boolean; readonly dryRun: boolean; readonly interactive?: boolean },
) {
  const databasePath = paths.dbPath;
  const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
  const status = yield* maintenance.inspect(databasePath);
  const incrementalVacuumEnabled = status.autoVacuum === 2;
  yield* Console.log(
    `Database: ${formatBytes(status.databaseBytes)}, ${formatBytes(status.reclaimableBytes)} reclaimable.`,
  );
  const legacyRecords = status.legacyOnlyRecords;
  if (status.legacyDatabaseBytes !== null) {
    yield* Console.log(
      `Database from before 0.1.0: ${formatBytes(status.legacyDatabaseBytes)}, kept for rolling back.`,
    );
    if (legacyRecords === null) {
      yield* Console.log(
        "  Could not check for missing projects or threads. Keep the old database.",
      );
    } else if (legacyRecords.projects > 0 || legacyRecords.threads > 0) {
      yield* Console.log(
        `  The current database is missing legacy records. Projects missing: ${legacyRecords.projects}. Threads missing: ${legacyRecords.threads}. Keep the old database for recovery.`,
      );
    }
  }
  const repairs = [
    ...(incrementalVacuumEnabled && status.reclaimableBytes === 0
      ? []
      : [
          {
            id: "database" as const,
            title: "Reclaim database space",
            description: `${
              incrementalVacuumEnabled
                ? "Returns unused space to disk."
                : "Returns unused space to disk and turns on automatic shrinking."
            }\n  Rewrites the whole ${formatBytes(status.databaseBytes)} database, which can take more than an hour on a large database or slow disk.\n  Pauses the background service, if installed, while it runs and may need temporary disk space.`,
            recommended:
              !incrementalVacuumEnabled ||
              status.reclaimableBytes >= DATABASE_COMPACTION_RECOMMENDED_BYTES,
          },
        ]),
    ...(status.legacyDatabaseBytes === null ||
    legacyRecords === null ||
    legacyRecords.projects > 0 ||
    legacyRecords.threads > 0
      ? []
      : [
          {
            id: "legacy" as const,
            title: "Delete the database from before 0.1.0",
            description: `Frees ${formatBytes(status.legacyDatabaseBytes)}.\n  Warning: after this, a T3 Code version before 0.1.0 starts with no threads or settings, so you can no longer roll back.`,
            recommended: false,
          },
        ]),
  ];
  if (repairs.length === 0) {
    yield* Console.log("Nothing to repair.");
    return;
  }
  for (const repair of repairs) {
    yield* Console.log(
      `\n${repair.title}${repair.recommended ? " (recommended)" : ""}\n  ${repair.description}`,
    );
  }
  if (options.dryRun) {
    yield* Console.log("\nDry run: nothing changed.");
    return;
  }
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!options.fix && !interactive) {
    yield* Console.log(
      "\nRun in a terminal to choose repairs, or pass --fix for the recommended ones.",
    );
    return;
  }
  const selected = options.fix
    ? repairs.filter((repair) => repair.recommended).map((repair) => repair.id)
    : yield* Prompt.run(
        Prompt.MultiSelect({
          message: "Choose repairs to run",
          choices: repairs.map((repair) => ({
            title: repair.title + (repair.recommended ? " (recommended)" : ""),
            value: repair.id,
            selected: repair.recommended,
          })),
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed([]) }));
  if (selected.length === 0) {
    yield* Console.log(
      options.fix
        ? "No recommended repairs; nothing changed."
        : "No repairs selected; nothing changed.",
    );
    return;
  }
  if (selected.includes("database")) {
    // Check free space before pausing the background service or pruning the event store.
    yield* DatabaseMaintenance.checkReclaimSpace(
      databasePath,
      Math.max(0, status.databaseBytes - status.reclaimableBytes),
    );
    const service = yield* BootService.BootService;
    yield* Console.log("\nReclaiming database space. Each step is shown as it starts.");
    const startedAt = yield* Clock.monotonicTimeNanos;
    const reportStep = (step: DatabaseMaintenance.DatabaseCompactStep) =>
      Clock.monotonicTimeNanos.pipe(
        Effect.flatMap((now) =>
          Console.log(`  [${formatElapsed(now - startedAt)}] ${COMPACT_STEP_LABELS[step]}`),
        ),
      );
    // Report the repair before restarting, which can fail independently.
    yield* service
      .withStopped(
        lockServerHome(paths).pipe(
          Effect.andThen(maintenance.compact(databasePath, status, reportStep)),
          Effect.tap((result) =>
            Clock.monotonicTimeNanos.pipe(
              Effect.flatMap((now) =>
                Console.log(
                  `Done in ${formatElapsed(now - startedAt)}: ${formatBytes(result.beforeBytes)} -> ${formatBytes(result.afterBytes)}, ${result.deletedEventCount} superseded ${result.deletedEventCount === 1 ? "event" : "events"} removed.`,
                ),
              ),
            ),
          ),
          Effect.scoped,
        ),
      )
      .pipe(interruptOnHangup);
  }
  if (selected.includes("legacy")) {
    // Only pre-0.1.0 servers use this file; removal refuses while they hold it open.
    yield* maintenance.removeLegacyDatabase(databasePath);
    yield* Console.log("\nDeleted the database from before 0.1.0.");
  }
});

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(DoctorReport));

export const diagnose = Effect.fn("doctor.diagnose")(function* (
  input: DoctorRunInput,
  options: { fix: boolean; json: boolean },
) {
  const service = yield* Doctor.EnvironmentDoctorService;
  let report = yield* service.run(input);
  if (options.fix) {
    let changed = false;
    for (const check of report.checks) {
      for (const action of check.fixActions) {
        if (action.kind !== "run-command") continue;
        yield* service.applyFix({ checkId: check.id, fixId: action.id });
        changed = true;
      }
    }
    if (changed) report = yield* service.run(input);
  }
  if (options.json) return yield* Console.log(yield* encodeReport(report));
  yield* Console.log(`Environment Doctor · ${report.platform} ${report.arch}`);
  for (const check of report.checks) {
    yield* Console.log(
      `[${check.status}] ${check.title}${check.version ? " " + check.version : ""} · ${check.summary}`,
    );
    if (check.status === "warning" || check.status === "error") {
      yield* Console.log("  " + check.detail);
      for (const action of check.fixActions)
        yield* Console.log("  " + (action.command || action.label));
    }
  }
  const { ok, warning, error, skipped } = report.summary;
  yield* Console.log(`${ok} passed · ${warning} warnings · ${error} errors · ${skipped} skipped`);
});

export const doctorCommand = Command.make("doctor", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Print the diagnostic report as JSON."),
  ),
  category: Flag.Literals("category", DoctorCheckCategory.literals).pipe(Flag.optional),
  database: Flag.Boolean("database").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Inspect and repair the data directory instead of running environment checks.",
    ),
  ),
  fix: Flag.Boolean("fix").pipe(
    Flag.withDescription(
      "Apply safe environment fixes, or recommended database repairs with --database.",
    ),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show the repairs without changing anything, even with --fix."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Check environment health and suggest fixes. Use --database for data directory repairs.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.database && (flags.json || Option.isSome(flags.category))) {
        return yield* new CliError.UserError({
          cause: "Use --json and --category with environment diagnostics only. Omit --database.",
        });
      }
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        prepareDirectories: flags.database && !flags.dryRun,
        quietLogs: flags.json,
        selectAutomaticPort: (preferred) => Effect.succeed(preferred),
      });
      if (!flags.database) {
        const input = Option.isSome(flags.category) ? { categories: [flags.category.value] } : {};
        const live = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
          Effect.orElseSucceed(() => Option.none()),
        );
        const hostConfig = Option.isSome(live)
          ? { ...config, port: live.value.port, host: live.value.host ?? config.host }
          : config;
        return yield* diagnose(input, { fix: flags.fix && !flags.dryRun, json: flags.json }).pipe(
          Effect.provide(
            Doctor.layer.pipe(
              Layer.provide(Layer.merge(ServerConfig.layer(hostConfig), ProcessRunner.layer)),
            ),
          ),
        );
      }
      yield* reportSettingsFile().pipe(
        Effect.provide(ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
      );
      yield* runDoctor(config, { fix: flags.fix, dryRun: flags.dryRun }).pipe(
        Effect.provide(Layer.merge(DatabaseMaintenance.layer, CliService.layer(config))),
      );
    }),
  ),
);
