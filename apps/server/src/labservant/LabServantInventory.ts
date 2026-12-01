// @effect-diagnostics nodeBuiltinImport:off - Free disk space needs statfs, which effect's FileSystem lacks.
import * as NodeFSP from "node:fs/promises";

import type { LabServantClient, LabServantError } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantMysql from "./LabServantMysql.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { clientMappings } from "./lib/envfile.ts";
import { sizesQuery } from "./lib/mysql.ts";
import { generateName } from "./lib/names.ts";

export interface HerdSite {
  readonly name: string;
  readonly url: string;
  readonly path: string;
  readonly php: string;
  readonly secured: boolean;
}

export interface Inventory {
  /** The database the source checkout's .env names. */
  readonly sourceDatabase: string;
  readonly clients: ReadonlyArray<LabServantClient>;
  /** Herd sites; empty without Herd. */
  readonly sites: ReadonlyArray<HerdSite>;
  /** `unreadable` when Herd is installed but its site list could not be read. */
  readonly herd: "ok" | "unavailable" | "unreadable";
  readonly freeBytes: number | null;
  readonly collectedAt: string;
}

/** Telescope history; a development copy creates these tables without rows. */
export const TELEMETRY_TABLES = [
  "telescope_entries",
  "telescope_entries_tags",
  "telescope_monitoring",
] as const;

/** Client databases and sizes, Herd sites and free disk. Port of LS Manager's `system.ts`. */
export class LabServantInventory extends Context.Service<
  LabServantInventory,
  {
    /** Cached for 30 seconds unless `refresh`. */
    readonly collect: (refresh?: boolean) => Effect.Effect<Inventory, LabServantError>;
    /** The last inventory without waiting, if any. */
    readonly cached: Effect.Effect<Option.Option<Inventory>>;
    readonly invalidate: Effect.Effect<void>;
    /** A free city name for a new environment. */
    readonly suggestName: Effect.Effect<string, LabServantError>;
  }
>()("t3/labservant/LabServantInventory") {}

const CACHE_FOR = 30_000;
const HERD_TIMEOUT = "20 seconds";

// Herd's list includes each site's whole .env; only these fields are kept.
const HerdSiteRecord = Schema.Struct({
  site: Schema.String,
  url: Schema.String,
  path: Schema.String,
  phpVersion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  secured: Schema.optionalKey(Schema.Unknown),
});
const decodeHerdSites = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(HerdSiteRecord)),
);

const make = Effect.gen(function* () {
  const core = yield* LabServantCore.LabServantCore;
  const mysql = yield* LabServantMysql.LabServantMysql;
  const exec = yield* LabServantExec.LabServantExec;
  const settings = yield* LabServantSettings.LabServantSettings;
  const store = yield* LabServantStore.LabServantStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const refreshing = yield* Semaphore.make(1);
  let cache: { readonly at: number; readonly value: Inventory } | undefined;
  let completed = 0;

  const customerFolders = (sourcePath: string) =>
    fileSystem.readDirectory(path.join(sourcePath, "app/Customers")).pipe(
      Effect.flatMap((names) =>
        Effect.filter(names, (name) =>
          fileSystem.stat(path.join(sourcePath, "app/Customers", name)).pipe(
            Effect.map((info) => info.type === "Directory"),
            Effect.orElseSucceed(() => false),
          ),
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );

  const herdSites = Effect.fn("LabServantInventory.herdSites")(function* (sourcePath: string) {
    const output = yield* exec.run(["herd", "sites", "--json"], {
      cwd: sourcePath,
      timeout: HERD_TIMEOUT,
    });
    const records = yield* decodeHerdSites(output);
    // Linked sites are symlinks in Herd's config folder; report the real checkout.
    return yield* Effect.forEach(records, (record) => {
      const sitePath = record.path.replace(/\/$/, "");
      return fileSystem.realPath(sitePath).pipe(
        Effect.orElseSucceed(() => sitePath),
        Effect.map((real): HerdSite => ({
          name: record.site,
          url: record.url,
          path: real,
          php: record.phpVersion ?? "",
          secured: Boolean(record.secured),
        })),
      );
    });
  });

  const freeBytes = (root: string) =>
    Effect.tryPromise({ try: () => NodeFSP.statfs(root), catch: () => null }).pipe(
      Effect.map((disk) => disk.bavail * disk.bsize),
      Effect.orElseSucceed(() => null),
    );

  const collectNow = Effect.gen(function* () {
    const { sourcePath, root, sourceEnv } = yield* core.context;
    const envText = yield* fileSystem
      .readFileString(path.join(sourcePath, ".env"))
      .pipe(Effect.orElseSucceed(() => ""));
    const [databases, sizeRows, customers, capabilities, free] = yield* Effect.all(
      [
        mysql.databases,
        mysql.query(sizesQuery(TELEMETRY_TABLES)),
        customerFolders(sourcePath),
        settings.capabilities,
        freeBytes(root),
      ],
      { concurrency: "unbounded" },
    );
    const present = new Set(databases);
    const sizes = new Map(
      sizeRows.map(([schema, bytes, telemetry]) => [
        schema ?? "",
        { bytes: Number(bytes), telemetryBytes: Number(telemetry) },
      ]),
    );
    const clients = [...clientMappings(envText).keys()]
      .filter((client) => customers.some((folder) => folder.toLowerCase() === client.toLowerCase()))
      .map((name): LabServantClient => {
        const database = `labservant_${name.toLowerCase()}`;
        const size = sizes.get(database);
        return {
          name,
          database,
          available: present.has(database) && (size?.bytes ?? 0) > 0,
          bytes: size?.bytes ?? 0,
          telemetryBytes: size?.telemetryBytes ?? 0,
        };
      })
      .sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));
    const sites = capabilities.herd
      ? yield* herdSites(sourcePath).pipe(Effect.option)
      : Option.some<ReadonlyArray<HerdSite>>([]);
    const now = yield* Clock.currentTimeMillis;
    const collectedAt = DateTime.formatIso(yield* DateTime.now);
    const value: Inventory = {
      sourceDatabase: sourceEnv.DB_DATABASE ?? "",
      clients,
      sites: Option.getOrElse(sites, () => []),
      herd: !capabilities.herd ? "unavailable" : Option.isSome(sites) ? "ok" : "unreadable",
      freeBytes: free,
      collectedAt,
    };
    cache = { at: now, value };
    completed++;
    return value;
  }).pipe(Effect.withSpan("LabServantInventory.collectNow"));

  const collect = Effect.fn("LabServantInventory.collect")(function* (refresh = false) {
    const now = yield* Clock.currentTimeMillis;
    if (!refresh && cache !== undefined && now - cache.at < CACHE_FOR) return cache.value;
    const seen = completed;
    // One collection at a time; a caller that waited gets the one that finished meanwhile.
    return yield* refreshing.withPermits(1)(
      Effect.suspend(() =>
        completed !== seen && cache !== undefined ? Effect.succeed(cache.value) : collectNow,
      ),
    );
  });

  const suggestName = Effect.gen(function* () {
    const { root } = yield* core.context;
    const state = yield* store.read;
    const sites = yield* collect().pipe(
      Effect.map((inventory) => inventory.sites.map((site) => site.name)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    const folders = yield* fileSystem
      .readDirectory(root)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return generateName([
      ...state.environments.filter((env) => env.status !== "removed").map((env) => env.name),
      ...sites,
      ...folders,
    ]);
  }).pipe(Effect.withSpan("LabServantInventory.suggestName"));

  return LabServantInventory.of({
    collect,
    cached: Effect.sync(() => Option.fromNullishOr(cache?.value)),
    invalidate: Effect.sync(() => {
      cache = undefined;
    }),
    suggestName,
  });
});

export const layer = Layer.effect(LabServantInventory, make);
