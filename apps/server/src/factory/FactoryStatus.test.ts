import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import * as FactoryStatus from "./FactoryStatus.ts";

const withStatus = <A, E>(
  use: Effect.Effect<A, E, FactoryStatus.FactoryStatus | SqlClient.SqlClient>,
  migrate: boolean,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-factory-status-" });
    const database = NodeSqliteClient.layer({
      filename: path.join(directory, "state.sqlite"),
    });
    const migrations = migrate
      ? Layer.effectDiscard(WorkflowsMigration).pipe(Layer.provide(database))
      : Layer.empty;
    const statusLayer = FactoryStatus.layer.pipe(
      Layer.provideMerge(Layer.merge(database, migrations)),
    );
    return yield* Effect.provide(use, statusLayer);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect("returns the stored factory status JSON text", () =>
  withStatus(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO workflow_store (key, value_json, updated_at)
        VALUES ('factory.status', '{"schemaVersion":1}', '2026-12-15T12:00:00.000Z')
      `;
      const status = yield* FactoryStatus.FactoryStatus;
      assert.equal(yield* status.read(), '{"schemaVersion":1}');
    }),
    true,
  ),
);

it.effect("returns null when the factory status row is missing", () =>
  withStatus(
    Effect.gen(function* () {
      const status = yield* FactoryStatus.FactoryStatus;
      assert.equal(yield* status.read(), null);
    }),
    true,
  ),
);

it.effect("returns null instead of a defect when the workflow store table is missing", () =>
  withStatus(
    Effect.gen(function* () {
      const status = yield* FactoryStatus.FactoryStatus;
      const exit = yield* Effect.exit(status.read());
      assert.isTrue(Exit.isSuccess(exit));
      if (Exit.isSuccess(exit)) assert.equal(exit.value, null);
    }),
    false,
  ),
);

it.effect(
  "returns null for an oversized stored value and returns a value just below the limit",
  () =>
    withStatus(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const status = yield* FactoryStatus.FactoryStatus;
        const justUnder = "x".repeat(64 * 1024 - 1);
        yield* sql`
        INSERT INTO workflow_store (key, value_json, updated_at)
        VALUES ('factory.status', ${justUnder}, '2026-12-15T12:00:00.000Z')
      `;
        assert.equal(yield* status.read(), justUnder);
        const oversized = "x".repeat(64 * 1024 + 1);
        yield* sql`
        UPDATE workflow_store
        SET value_json = ${oversized}
        WHERE key = 'factory.status'
      `;
        assert.equal(yield* status.read(), null);
      }),
      true,
    ),
);

it.effect("uses UTF-8 bytes when checking the stored factory status size", () =>
  withStatus(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const status = yield* FactoryStatus.FactoryStatus;
      const underByteCount = 64 * 1024 - 1;
      const underCharacterCount = Math.floor(underByteCount / 3);
      const multibyte = "界".repeat(underCharacterCount);
      assert.equal(Buffer.byteLength(multibyte, "utf8"), underCharacterCount * 3);
      assert.isBelow(multibyte.length, 64 * 1024);
      yield* sql`
        INSERT INTO workflow_store (key, value_json, updated_at)
        VALUES ('factory.status', ${multibyte}, '2026-12-15T12:00:00.000Z')
      `;
      assert.equal(yield* status.read(), multibyte);

      const overInBytes = "界".repeat((64 * 1024) / 3 + 1);
      yield* sql`
        UPDATE workflow_store
        SET value_json = ${overInBytes}
        WHERE key = 'factory.status'
      `;
      assert.equal(yield* status.read(), null);
    }),
    true,
  ),
);

it.effect("returns exactly 64 KB and rejects one byte more", () =>
  withStatus(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const status = yield* FactoryStatus.FactoryStatus;
      const exact = "x".repeat(64 * 1024);
      yield* sql`
        INSERT INTO workflow_store (key, value_json, updated_at)
        VALUES ('factory.status', ${exact}, '2026-12-15T12:00:00.000Z')
      `;
      assert.equal(yield* status.read(), exact);

      yield* sql`
        UPDATE workflow_store
        SET value_json = ${"x".repeat(64 * 1024 + 1)}
        WHERE key = 'factory.status'
      `;
      assert.equal(yield* status.read(), null);
    }),
    true,
  ),
);

it.effect("surfaces a workflow store read failure that is not a missing table", () =>
  withStatus(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE workflow_store`;
      yield* sql`
        CREATE VIEW workflow_store AS
        SELECT value_json FROM missing_factory_read_dependency
      `;
      const status = yield* FactoryStatus.FactoryStatus;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(status.read())));
    }),
    true,
  ),
);

it.effect("does not treat a mixed interruption and missing-table cause as missing", () =>
  Effect.sync(() => {
    const mixed = Cause.combine(Cause.die(new Error("no such table: workflow_store")))(
      Cause.interrupt(),
    );
    assert.isTrue(Cause.hasInterrupts(mixed));
    assert.isFalse(FactoryStatus.isMissingWorkflowStore(mixed));
  }),
);
