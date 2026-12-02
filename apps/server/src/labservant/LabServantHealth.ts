import {
  LABSERVANT_SOURCE_TARGET,
  type LabServantError,
  type LabServantHealthSummary,
  type LabServantHerdDiagnostics,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantLogs from "./LabServantLogs.ts";
import * as LabServantMysql from "./LabServantMysql.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import { missingKeys, normalizeSiteUrl, parseEnv } from "./lib/envfile.ts";

/**
 * Cheap checks of whether a checkout is usable, without booting Laravel, plus Herd
 * diagnostics (a "not available" state off macOS). Port of `health.ts` and `herd.ts`.
 * Callers store results in LabServantObservations.
 */
export class LabServantHealth extends Context.Service<
  LabServantHealth,
  {
    /** `target` is an environment id or `"source"`. */
    readonly check: (target: string) => Effect.Effect<LabServantHealthSummary, LabServantError>;
    readonly herd: (target: string) => Effect.Effect<LabServantHerdDiagnostics, LabServantError>;
    /** Live normalized `APP_URL` from the source checkout's `.env`, or `null` when absent/invalid. */
    readonly sourceSiteUrl: Effect.Effect<string | null>;
  }
>()("t3/labservant/LabServantHealth") {}

const NAME_LIMIT = 20;
const HERD_TIMEOUT = "10 seconds";
const TRUTHY = new Set(["true", "1", "on", "yes"]);

export const HERD_UNAVAILABLE = "Herd isn't available on this machine.";
const HERD_STATUS_UNAVAILABLE =
  "Herd status is unavailable. Keep Herd running and check that your version supports herd status --json.";
const HERD_SITE_UNAVAILABLE =
  "Herd could not inspect this site. Check its site link and that your version supports herd site:info --json.";

const quoteIdentifier = (name: string) => `\`${name.replaceAll("`", "``")}\``;
const quoteString = (value: string) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

/**
 * Migrations not run yet, and ones the database ran that neither this checkout nor the
 * client database it was copied from has: drift from a branch checked out earlier.
 * Client databases carry release migrations that are not on master; those are left out.
 */
function compareMigrations(
  files: ReadonlyArray<string>,
  ran: ReadonlyArray<string>,
  client: ReadonlyArray<string>,
): { readonly pending: Array<string>; readonly unknown: Array<string> } {
  const ranSet = new Set(ran);
  const fileSet = new Set(files);
  const copied = new Set(client);
  return {
    pending: files.filter((name) => !ranSet.has(name)).toSorted(),
    unknown:
      files.length === 0
        ? []
        : ran.filter((name) => !fileSet.has(name) && !copied.has(name)).toSorted(),
  };
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

const parseJson = (text: string) => Option.liftThrowable(() => asRecord(JSON.parse(text)))();

type HerdRuntime = NonNullable<LabServantHerdDiagnostics["runtime"]>;

/** `herd status --json`, or undefined when it can't be read. */
function herdRuntime(text: string): HerdRuntime | undefined {
  const data = Option.getOrUndefined(parseJson(text));
  if (data === undefined || typeof data.version !== "string" || !Array.isArray(data.services))
    return undefined;
  const fpm = asRecord(data.fpm);
  const services = [
    ...data.services,
    ...(Array.isArray(data.extraServices) ? data.extraServices : []),
  ].flatMap((service) => {
    const entry = asRecord(service);
    return typeof entry?.name === "string" && typeof entry.status === "string"
      ? [{ name: entry.name, status: entry.status }]
      : [];
  });
  return {
    version: data.version,
    fpm:
      fpm?.repairing === true
        ? "repairing"
        : fpm?.healthy === true
          ? "healthy"
          : fpm?.healthy === false
            ? "unhealthy"
            : "unknown",
    services,
  };
}

/**
 * Only PHP-FPM is a problem: services span the whole Mac, and a stopped PHP version
 * or extra service may belong to another site or be off on purpose.
 */
function herdRuntimeProblems(runtime: HerdRuntime): Array<string> {
  if (runtime.fpm === "repairing") return ["Herd is repairing PHP-FPM."];
  if (runtime.fpm === "unhealthy")
    return ["Herd's PHP-FPM is unhealthy. Restart Herd or repair PHP-FPM from Herd."];
  return [];
}

/** Only the diagnostic fields of `herd site:info --json`; it also returns the whole .env. */
function herdSite(text: string):
  | {
      readonly url: string;
      readonly php: string;
      readonly secured: boolean;
      readonly node: string;
      readonly artisanDev: boolean;
    }
  | undefined {
  const data = Option.getOrUndefined(parseJson(text));
  if (data === undefined || typeof data.phpVersion !== "string" || typeof data.url !== "string")
    return undefined;
  return {
    url: data.url,
    php: data.phpVersion,
    secured: data.secured === true,
    node: typeof data.nodeVersion === "string" ? data.nodeVersion : "Unknown",
    artisanDev: data.hasDevCommand === true,
  };
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const core = yield* LabServantCore.LabServantCore;
  const mysql = yield* LabServantMysql.LabServantMysql;
  const logs = yield* LabServantLogs.LabServantLogs;
  const exec = yield* LabServantExec.LabServantExec;
  const settings = yield* LabServantSettings.LabServantSettings;

  const readOr = (file: string, fallback: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => fallback));
  const column = (rows: LabServantMysql.MysqlRows) =>
    rows.flatMap((row) => (typeof row[0] === "string" ? [row[0]] : []));

  const migrationFiles = (root: string) =>
    fileSystem.readDirectory(path.join(root, "database/migrations")).pipe(
      Effect.map((names) =>
        names.filter((name) => name.endsWith(".php")).map((name) => name.slice(0, -4)),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );

  const databaseSizes = (databases: ReadonlyArray<string>) =>
    databases.length === 0
      ? Effect.succeed(new Map<string, number>())
      : mysql
          .query(
            `SELECT table_schema, COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema IN (${databases.map(quoteString).join(", ")}) GROUP BY table_schema`,
          )
          .pipe(
            Effect.map(
              (rows) =>
                new Map(
                  rows.flatMap(([name, bytes]) =>
                    typeof name === "string" ? [[name, Number(bytes ?? 0)] as const] : [],
                  ),
                ),
            ),
            Effect.orElseSucceed(() => new Map<string, number>()),
          );

  const check = Effect.fn("LabServantHealth.check")(function* (target: string) {
    const { path: root, env } = yield* core.workingPath(target, { allowBusy: true });
    const problems: Array<string> = [];
    const envText = yield* readOr(path.join(root, ".env"), "");
    const values = parseEnv(envText);
    const on = (key: string) => TRUTHY.has((values[key] ?? "").toLowerCase());
    if (env !== undefined && values.DB_DATABASE !== env.database)
      problems.push(".env no longer points at this environment's database.");
    const database = env?.database ?? values.DB_DATABASE ?? "";
    const testDatabase =
      env?.testDatabase ??
      parseEnv(yield* readOr(path.join(root, ".env.testing"), "")).DB_DATABASE ??
      "";
    const clientDatabase = env?.sourceDatabase ?? "";

    const files = yield* migrationFiles(root);
    const db = quoteIdentifier(database);
    const tables = yield* database === ""
      ? Effect.undefined
      : Effect.all(
          [
            mysql.query(`SELECT migration FROM ${db}.migrations`).pipe(Effect.map(column)),
            mysql.value(`SELECT COUNT(*) FROM ${db}.users WHERE netid LIKE 'anonym%'`).pipe(
              Effect.map((count) => (count === null ? null : Number(count) >= 5)),
              Effect.orElseSucceed(() => null),
            ),
            clientDatabase === ""
              ? Effect.succeed<ReadonlyArray<string>>([])
              : mysql
                  .query(`SELECT migration FROM ${quoteIdentifier(clientDatabase)}.migrations`)
                  .pipe(
                    Effect.map(column),
                    Effect.orElseSucceed((): ReadonlyArray<string> => []),
                  ),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.orElseSucceed(() => undefined));
    if (tables === undefined) problems.push("The application database could not be read.");
    const [ran, anonymized, client] = tables ?? [[], null, []];
    const { pending, unknown } = compareMigrations(files, ran, client);

    const [sizes, example, vite, errors, checkedAt] = yield* Effect.all(
      [
        databaseSizes([database, testDatabase].filter((name) => name !== "")),
        readOr(path.join(root, ".env.example"), ""),
        fileSystem.readFileString(path.join(root, "public/hot")).pipe(
          Effect.map((text) => text.trim()),
          Effect.orElseSucceed(() => null),
        ),
        logs.recentErrors(root).pipe(Effect.orElseSucceed(() => ({ count: 0 }))),
        DateTime.now,
      ],
      { concurrency: "unbounded" },
    );

    return {
      checkedAt: DateTime.formatIso(checkedAt),
      pendingMigrations: tables === undefined ? 0 : pending.length,
      unknownMigrations: unknown.length,
      unknownNames: unknown.slice(0, NAME_LIMIT),
      errorsLastHour: errors.count,
      vite,
      envMissing: example !== "" && envText !== "" ? missingKeys(example, envText).length : 0,
      anonymized,
      telescope: on("TELESCOPE_ENABLED"),
      debugbar: on("DEBUGBAR_ENABLED"),
      databaseBytes: sizes.get(database) ?? 0,
      testDatabaseBytes: sizes.get(testDatabase) ?? 0,
      problems,
    } satisfies LabServantHealthSummary;
  });

  const herd = Effect.fn("LabServantHealth.herd")(function* (target: string) {
    const { path: root } = yield* core.workingPath(target, { allowBusy: true });
    if (!(yield* settings.capabilities).herd)
      return {
        available: false,
        linked: false,
        secured: false,
        isolatedPhp: null,
        url: null,
        problems: [HERD_UNAVAILABLE],
      } satisfies LabServantHerdDiagnostics;
    const ask = (command: string) =>
      exec
        .run(["herd", command, "--json"], { cwd: root, timeout: HERD_TIMEOUT })
        .pipe(Effect.orElseSucceed(() => ""));
    const [statusText, siteText] = yield* Effect.all([ask("status"), ask("site:info")], {
      concurrency: "unbounded",
    });
    const runtime = herdRuntime(statusText);
    const problems =
      runtime === undefined ? [HERD_STATUS_UNAVAILABLE] : herdRuntimeProblems(runtime);
    const site = herdSite(siteText);
    if (site === undefined && target !== LABSERVANT_SOURCE_TARGET)
      problems.push(HERD_SITE_UNAVAILABLE);
    return {
      available: true,
      linked: site !== undefined,
      secured: site?.secured ?? false,
      isolatedPhp: site?.php ?? null,
      url: site?.url ?? null,
      ...(runtime === undefined ? {} : { runtime }),
      ...(site === undefined ? {} : { site: { node: site.node, artisanDev: site.artisanDev } }),
      problems,
    } satisfies LabServantHerdDiagnostics;
  });

  const sourceSiteUrl = core.context.pipe(
    Effect.flatMap(({ sourcePath }) => readOr(path.join(sourcePath, ".env"), "")),
    Effect.map((text) => normalizeSiteUrl(parseEnv(text).APP_URL)),
    Effect.orElseSucceed(() => null),
    Effect.withSpan("LabServantHealth.sourceSiteUrl"),
  );

  return LabServantHealth.of({ check, herd, sourceSiteUrl });
});

export const layer = Layer.effect(LabServantHealth, make);
