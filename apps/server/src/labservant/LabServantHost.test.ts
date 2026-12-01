import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type LabServantCapabilities } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { layerRuntime, makeCheckouts } from "./LabServant.testkit.ts";
import * as LabServantCore from "./LabServantCore.ts";
import * as LabServantExec from "./LabServantExec.ts";
import * as LabServantHost from "./LabServantHost.ts";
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
  platform: "darwin",
  herd: true,
  tablePlus: true,
  finder: true,
  mysqlClient: true,
  clone: "clonefile",
};

const SOURCE_ENV =
  "DB_HOST=127.0.0.1\nDB_PORT=3306\nDB_USERNAME=root\nDB_PASSWORD=p@ss word\nDB_DATABASE=labservant_acme\n";

const withHost = <A, E>(
  capabilities: LabServantCapabilities,
  status: LabServantStore.StoredEnvironmentStatus,
  use: (context: {
    readonly host: LabServantHost.LabServantHost["Service"];
    readonly fake: LabServantExec.FakeExec;
    readonly checkout: string;
    readonly sourcePath: string;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkouts = yield* makeCheckouts(SOURCE_ENV);
    const checkout = path.join(checkouts.root, "labservant.ghent");
    yield* fileSystem.makeDirectory(checkout);
    yield* fileSystem.writeFileString(
      path.join(checkout, ".ls-manager.json"),
      JSON.stringify({ id: "id-ghent" }),
    );
    const database = databaseName("labservant.ghent", "id-ghent");
    yield* fileSystem.makeDirectory(path.join(checkouts.stateDir, "labservant"));
    yield* fileSystem.writeFileString(
      path.join(checkouts.stateDir, "labservant", "state.json"),
      JSON.stringify({
        version: 4,
        jobs: [],
        environments: [
          {
            id: "id-ghent",
            name: "labservant.ghent",
            path: checkout,
            client: "ACME",
            database,
            testDatabase: `${database}_test`,
            ownedDatabases: [database, `${database}_test`],
            status,
            createdAt: "2026-11-01T00:00:00.000Z",
            linked: false,
            sourceDatabase: "labservant_acme",
          },
        ],
      }),
    );
    const fake = LabServantExec.makeFake({ run: { open: () => Effect.succeed("") } });
    return yield* Effect.gen(function* () {
      yield* (yield* LabServantCore.LabServantCore).activate({
        enabled: true,
        sourcePath: checkouts.sourcePath,
        root: checkouts.root,
        prefs: DEFAULT_SERVER_SETTINGS.labservant,
      });
      yield* (yield* LabServantStore.LabServantStore).acquire;
      return yield* use({
        host: yield* LabServantHost.LabServantHost,
        fake,
        checkout,
        sourcePath: checkouts.sourcePath,
      });
    }).pipe(
      Effect.provide(
        LabServantHost.layer.pipe(
          Layer.provideMerge(
            Layer.mock(LabServantSettings.LabServantSettings)({
              capabilities: Effect.succeed(capabilities),
            }),
          ),
          Layer.provideMerge(layerRuntime({ home: checkouts.home, exec: fake.layer })),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("LabServantHost", () => {
  it.effect("Finder and TablePlus are not available on this machine without macOS", () =>
    withHost(LINUX, "ready", ({ host, fake }) =>
      Effect.gen(function* () {
        for (const app of ["finder", "tableplus"] as const) {
          const refused = yield* Effect.flip(host.open("id-ghent", app));
          assert(refused._tag === "LabServantRefusal");
          expect(refused.reason).toBe("unavailable-on-machine");
        }
        expect(fake.calls).toEqual([]);
      }),
    ),
  );

  it.effect("opens a checkout in Finder and its own database in TablePlus, even when failed", () =>
    withHost(MAC, "failed", ({ host, fake, checkout, sourcePath }) =>
      Effect.gen(function* () {
        yield* host.open("id-ghent", "finder");
        yield* host.open("id-ghent", "tableplus");
        yield* host.open("source", "tableplus");
        const database = databaseName("labservant.ghent", "id-ghent");
        expect(fake.calls.map((call) => [call.argv, call.cwd])).toEqual([
          [["open", checkout], checkout],
          [
            [
              "open",
              "-a",
              "TablePlus",
              `mysql://root:p%40ss%20word@127.0.0.1:3306/${database}?statusColor=2F96B4&env=local&name=labservant.ghent`,
            ],
            checkout,
          ],
          [
            [
              "open",
              "-a",
              "TablePlus",
              "mysql://root:p%40ss%20word@127.0.0.1:3306/labservant_acme?statusColor=2F96B4&env=local&name=labservant",
            ],
            sourcePath,
          ],
        ]);
      }),
    ),
  );
});
