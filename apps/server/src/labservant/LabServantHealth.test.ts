import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type LabServantCapabilities,
  LabServantRefusal,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { layerRuntime, makeCheckouts } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantHealth from "./LabServantHealth.ts";
import * as LabServantLogs from "./LabServantLogs.ts";
import * as LabServantMysql from "./LabServantMysql.ts";
import * as LabServantSettings from "./LabServantSettings.ts";
import * as LabServantStore from "./LabServantStore.ts";
import { databaseName } from "./lib/names.ts";

const LINUX: LabServantCapabilities = {
  platform: "linux",
  herd: false,
  tablePlus: false,
  finder: false,
  mysqlClient: false,
  clone: "reflink",
};
const MAC: LabServantCapabilities = {
  ...LINUX,
  platform: "darwin",
  herd: true,
  finder: true,
  clone: "clonefile",
};

const NAME = "labservant.amsterdam";
const ID = "id-amsterdam";
const DATABASE = databaseName(NAME, ID);
const TEST_DATABASE = databaseName(NAME, ID, "_test");

/**
 * Health over one owned environment checkout. `query` answers the database's SQL;
 * `fake` scripts host commands such as `herd`.
 */
const withHealth = <A, E>(
  body: (input: {
    readonly health: LabServantHealth.LabServantHealth["Service"];
    readonly envPath: string;
    readonly sourcePath: string;
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: {
    /** Rows for a statement; `undefined` fails it as an unreachable database would. */
    readonly query?: (sql: string) => LabServantMysql.MysqlRows | undefined;
    readonly capabilities?: LabServantCapabilities;
    readonly fake?: LabServantExec.FakeExec;
  } = {},
) =>
  Effect.gen(function* () {
    const checkouts = yield* makeCheckouts();
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const envPath = path.join(checkouts.root, NAME);
    yield* fileSystem.makeDirectory(envPath, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(envPath, ".ls-manager.json"),
      JSON.stringify({ id: ID }),
    );
    yield* fileSystem.writeFileString(path.join(envPath, ".env"), `DB_DATABASE=${DATABASE}\n`);
    const state: LabServantStore.LabServantState = {
      version: 4,
      environments: [
        {
          id: ID,
          name: NAME,
          path: envPath,
          client: "VU",
          database: DATABASE,
          testDatabase: TEST_DATABASE,
          ownedDatabases: [DATABASE, TEST_DATABASE],
          status: "ready",
          createdAt: "2026-11-01T00:00:00.000Z",
          linked: true,
          sourceDatabase: "labservant_vu",
        },
      ],
      jobs: [],
    };
    yield* fileSystem.makeDirectory(path.join(checkouts.stateDir, "labservant"), {
      recursive: true,
    });
    yield* fileSystem.writeFileString(
      path.join(checkouts.stateDir, "labservant", "state.json"),
      JSON.stringify(state),
    );

    const query = options.query ?? (() => []);
    const answer = (sql: string) =>
      Effect.suspend(() => {
        const rows = query(sql);
        return rows === undefined
          ? Effect.fail(new LabServantRefusal({ reason: "unavailable-on-machine" }))
          : Effect.succeed(rows);
      });
    const mysql = Layer.mock(LabServantMysql.LabServantMysql)({
      query: answer,
      value: (sql) => answer(sql).pipe(Effect.map((rows) => rows[0]?.[0] ?? null)),
    });
    const settings = Layer.mock(LabServantSettings.LabServantSettings)({
      capabilities: Effect.succeed(options.capabilities ?? LINUX),
    });
    const fake = options.fake ?? LabServantExec.makeFake();
    return yield* Effect.gen(function* () {
      yield* (yield* LabServantStore.LabServantStore).acquire;
      yield* (yield* LabServantCore.LabServantCore).activate({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        prefs: DEFAULT_SERVER_SETTINGS.labservant,
      });
      return yield* body({
        health: yield* LabServantHealth.LabServantHealth,
        envPath,
        sourcePath: checkouts.sourcePath,
      });
    }).pipe(
      Effect.provide(
        LabServantHealth.layer.pipe(
          Layer.provideMerge(LabServantLogs.layer),
          Layer.provideMerge(Layer.mergeAll(mysql, settings)),
          Layer.provideMerge(layerRuntime({ home: checkouts.home, exec: fake.layer })),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("LabServantHealth", () => {
  it.effect("names migrations from other commits, not the client copy's own or pending ones", () =>
    withHealth(
      ({ health, envPath }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.makeDirectory(path.join(envPath, "database/migrations"), {
            recursive: true,
          });
          for (const name of ["2026_01_01_000000_on_master", "2026_11_13_000000_not_run"])
            yield* fileSystem.writeFileString(
              path.join(envPath, "database/migrations", `${name}.php`),
              "<?php\n",
            );

          const summary = yield* health.check(ID);
          expect(summary.unknownNames).toEqual(["2026_11_12_000000_from_branch"]);
          expect(summary.unknownMigrations).toBe(1);
          expect(summary.pendingMigrations).toBe(1);
          expect(summary.databaseBytes).toBe(4096);
          expect(summary.testDatabaseBytes).toBe(1024);
          expect(summary.problems).toEqual([]);
        }),
      {
        query: (sql) => {
          // The client database has a release migration that master lacks; the copy has
          // it too, plus one from a branch.
          if (sql.includes("`labservant_vu`.migrations"))
            return [["2026_01_01_000000_on_master"], ["2025_06_01_000000_client_release"]];
          if (sql.includes(".migrations"))
            return [
              ["2026_01_01_000000_on_master"],
              ["2025_06_01_000000_client_release"],
              ["2026_11_12_000000_from_branch"],
            ];
          if (sql.includes("information_schema"))
            return [
              [DATABASE, "4096"],
              [TEST_DATABASE, "1024"],
            ];
          return [];
        },
      },
    ),
  );

  it.effect("reports a checkout whose database can't be read or whose .env moved", () =>
    withHealth(
      ({ health, envPath }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.writeFileString(
            path.join(envPath, ".env"),
            "DB_DATABASE=labservant_vu\nTELESCOPE_ENABLED=true\n",
          );
          yield* fileSystem.writeFileString(
            path.join(envPath, ".env.example"),
            "DB_DATABASE=\nTELESCOPE_ENABLED=\nNEW_KEY=\n",
          );
          yield* fileSystem.makeDirectory(path.join(envPath, "public"));
          yield* fileSystem.writeFileString(
            path.join(envPath, "public/hot"),
            "https://127.0.0.1:5173\n",
          );

          const summary = yield* health.check(ID);
          expect(summary.problems).toEqual([
            ".env no longer points at this environment's database.",
            "The application database could not be read.",
          ]);
          expect(summary.pendingMigrations).toBe(0);
          expect(summary.envMissing).toBe(1);
          expect(summary.telescope).toBe(true);
          expect(summary.vite).toBe("https://127.0.0.1:5173");
        }),
      { query: () => undefined },
    ),
  );

  it.effect("says Herd isn't available on a machine without it, without running herd", () => {
    const fake = LabServantExec.makeFake();
    return withHealth(
      ({ health }) =>
        Effect.gen(function* () {
          expect(yield* health.herd(ID)).toEqual({
            available: false,
            linked: false,
            secured: false,
            isolatedPhp: null,
            url: null,
            problems: [LabServantHealth.HERD_UNAVAILABLE],
          });
          expect(fake.calls).toEqual([]);
        }),
      { fake },
    );
  });

  it.effect("reads PHP-FPM, services and the site from Herd, keeping only diagnostics", () => {
    // Herd's real service states are words such as active, stopped and error.
    const fake = LabServantExec.makeFake({
      run: {
        herd: (call) =>
          Effect.succeed(
            call.argv[1] === "status"
              ? JSON.stringify({
                  version: "1.20.0",
                  fpm: { healthy: false },
                  services: [{ name: "nginx", status: "active" }],
                  extraServices: [{ name: "mysql", status: "stopped" }],
                })
              : JSON.stringify({
                  url: "https://amsterdam.test",
                  phpVersion: "8.3",
                  secured: true,
                  nodeVersion: "22.4.0",
                  hasDevCommand: true,
                  env: "DB_PASSWORD=hunter22-secret",
                }),
          ),
      },
    });
    return withHealth(
      ({ health, envPath }) =>
        Effect.gen(function* () {
          const diagnostics = yield* health.herd(ID);
          expect(diagnostics).toEqual({
            available: true,
            linked: true,
            secured: true,
            isolatedPhp: "8.3",
            url: "https://amsterdam.test",
            runtime: {
              version: "1.20.0",
              fpm: "unhealthy",
              services: [
                { name: "nginx", status: "active" },
                { name: "mysql", status: "stopped" },
              ],
            },
            site: { node: "22.4.0", artisanDev: true },
            // A stopped service may be off on purpose or belong to another site.
            problems: ["Herd's PHP-FPM is unhealthy. Restart Herd or repair PHP-FPM from Herd."],
          });
          expect(JSON.stringify(diagnostics)).not.toContain("hunter22");
          expect(fake.calls.map((call) => [call.argv.join(" "), call.cwd]).toSorted()).toEqual([
            ["herd site:info --json", envPath],
            ["herd status --json", envPath],
          ]);
        }),
      { fake, capabilities: MAC },
    );
  });

  it.effect("reads Herd diagnostics for the source checkout when linked", () => {
    const fake = LabServantExec.makeFake({
      run: {
        herd: (call) =>
          Effect.succeed(
            call.argv[1] === "status"
              ? JSON.stringify({
                  version: "1.20.0",
                  fpm: { healthy: true },
                  services: [{ name: "nginx", status: "active" }],
                })
              : JSON.stringify({
                  url: "https://labservant.test",
                  phpVersion: "8.4",
                  secured: true,
                  nodeVersion: "22.4.0",
                  hasDevCommand: false,
                }),
          ),
      },
    });
    return withHealth(
      ({ health, sourcePath }) =>
        Effect.gen(function* () {
          expect(yield* health.herd("source")).toEqual({
            available: true,
            linked: true,
            secured: true,
            isolatedPhp: "8.4",
            url: "https://labservant.test",
            runtime: {
              version: "1.20.0",
              fpm: "healthy",
              services: [{ name: "nginx", status: "active" }],
            },
            site: { node: "22.4.0", artisanDev: false },
            problems: [],
          });
          expect(fake.calls.map((call) => [call.argv.join(" "), call.cwd]).toSorted()).toEqual([
            ["herd site:info --json", sourcePath],
            ["herd status --json", sourcePath],
          ]);
        }),
      { fake, capabilities: MAC },
    );
  });

  it.effect(
    "degrades gracefully when source is not linked in Herd, without flagging a site problem",
    () => {
      const fake = LabServantExec.makeFake({
        run: {
          herd: (call) =>
            call.argv[1] === "status"
              ? Effect.succeed(
                  JSON.stringify({
                    version: "1.20.0",
                    fpm: { repairing: true },
                    services: [{ name: "nginx", status: "active" }],
                  }),
                )
              : Effect.succeed({ exitCode: 1, output: "Site not found" }),
        },
      });
      return withHealth(
        ({ health }) =>
          Effect.gen(function* () {
            expect(yield* health.herd("source")).toEqual({
              available: true,
              linked: false,
              secured: false,
              isolatedPhp: null,
              url: null,
              runtime: {
                version: "1.20.0",
                fpm: "repairing",
                services: [{ name: "nginx", status: "active" }],
              },
              problems: ["Herd is repairing PHP-FPM."],
            });
            const envDiag = yield* health.herd(ID);
            expect(envDiag.linked).toBe(false);
            expect(envDiag.problems).toEqual([
              "Herd is repairing PHP-FPM.",
              "Herd could not inspect this site. Check its site link and that your version supports herd site:info --json.",
            ]);
          }),
        { fake, capabilities: MAC },
      );
    },
  );
});
