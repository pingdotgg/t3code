import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import type {
  FeatureStateDeclaration,
  FeatureStateImplementation,
  FeatureStateMigration,
} from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import effectPackageJson from "effect/package.json" with { type: "json" };

import migrateFeatureState from "../persistence/FederationMigrations/134_FeaturePluginState.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";

const initial = {
  id: "initial",
  checksum: "a".repeat(64),
  fromVersion: 0,
  toVersion: 1,
};
const upgrade = {
  id: "add-future-field",
  checksum: "b".repeat(64),
  fromVersion: 1,
  toVersion: 2,
};
const third = {
  id: "finish-upgrade",
  checksum: "c".repeat(64),
  fromVersion: 2,
  toVersion: 3,
};
const originalValue = { text: "Saved preference", opaque: { preserve: ["unknown", 7] } };
const originalSchema = Schema.Struct({ text: Schema.String });
const upgradedSchema = Schema.Struct({ text: Schema.String, future: Schema.String });
const decodeRecord = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

const declaration = (patch: Partial<FeatureStateDeclaration> = {}): FeatureStateDeclaration => ({
  scope: "environment",
  namespace: "example.context",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [initial],
  ...patch,
});

function release(
  state: FeatureStateDeclaration,
  releaseId = `state-v${state.schemaVersion}`,
  pluginId = "example/context",
): FeaturePluginRelease & { readonly format: 2; readonly state: FeatureStateDeclaration } {
  return {
    format: 2,
    pluginId,
    releaseId,
    hostApiVersion: FEATURE_PLUGIN_API_VERSION,
    effectVersion: effectPackageJson.version,
    reactVersion: "19.2.4",
    state,
    operations: [{ localId: "read", version: "1", scope: "thread", access: "read" }],
    contributions: [{ localId: "context", kind: "toolbar", order: 0 }],
    artifacts: {
      node: { entry: "https://plugins.example.test/node/mf-manifest.json", expose: "./feature" },
      web: { entry: "/federation/context/mf-manifest.json", expose: "./ui" },
    },
  };
}

const implementation = (
  state: FeatureStateDeclaration = declaration(),
  migrations: ReadonlyArray<FeatureStateMigration> = [
    { ...initial, migrate: () => Effect.succeed(originalValue) },
  ],
  schema: FeatureStateImplementation["schema"] = originalSchema,
): FeatureStateImplementation => ({ declaration: state, migrations, schema });

const selection = (selected: ReadonlyArray<FeaturePluginRelease>) => ({
  format: 1 as const,
  plugins: selected.map((release) => ({ enabled: true, release })),
});

function storageLayer(filename = ":memory:", initialize = true) {
  const database = NodeSqliteClient.layer({ filename });
  return FeatureStateStore.layer.pipe(
    Layer.provideMerge(
      initialize
        ? Layer.effectDiscard(migrateFeatureState).pipe(Layer.provideMerge(database))
        : database,
    ),
  );
}

const persistedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    state: yield* sql`SELECT * FROM plugin_feature_state ORDER BY namespace`,
    migrations: yield* sql`
      SELECT * FROM plugin_feature_state_migrations ORDER BY namespace, to_version
    `,
    adoptions: yield* sql`SELECT * FROM plugin_feature_state_adoptions ORDER BY source_id`,
  };
});

describe("durable feature state", () => {
  it.effect.each([1, 2] as const)(
    "reopens upgraded state and respects reader floor %s without rewriting unknown fields",
    (minimumReaderVersion) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "feature-state-restart-" });
        const filename = path.join(root, "state.sqlite");
        const firstState = declaration();
        const firstRelease = release(firstState);
        yield* Effect.gen(function* () {
          const store = yield* FeatureStateStore.FeatureStateStore;
          yield* store.reserve(selection([firstRelease]));
          const prepared = yield* store.prepare(firstRelease, implementation());
          expect(prepared.value).toEqual(originalValue);
        }).pipe(Effect.provide(storageLayer(filename)));

        const nextState = declaration({
          schemaVersion: 2,
          minimumReaderVersion,
          migrations: [initial, upgrade],
        });
        const nextRelease = release(nextState);
        let initialRuns = 0;
        let upgradeRuns = 0;
        const nextImplementation = implementation(
          nextState,
          [
            {
              ...initial,
              migrate: () =>
                Effect.sync(() => {
                  initialRuns++;
                  return originalValue;
                }),
            },
            {
              ...upgrade,
              migrate: (value) =>
                decodeRecord(value).pipe(
                  Effect.map((record) => {
                    upgradeRuns++;
                    return { ...record, future: "Written by version two" };
                  }),
                ),
            },
          ],
          upgradedSchema,
        );
        const upgraded = yield* Effect.gen(function* () {
          const store = yield* FeatureStateStore.FeatureStateStore;
          yield* store.reserve(selection([nextRelease]));
          const state = yield* store.prepare(nextRelease, nextImplementation);
          expect(state).toMatchObject({
            schemaVersion: 2,
            minimumReaderVersion,
            value: { ...originalValue, future: "Written by version two" },
          });
          return yield* persistedRows;
        }).pipe(Effect.provide(storageLayer(filename, false)));
        expect(initialRuns).toBe(0);
        expect(upgradeRuns).toBe(1);

        yield* Effect.gen(function* () {
          const store = yield* FeatureStateStore.FeatureStateStore;
          yield* store.reserve(selection([firstRelease]));
          if (minimumReaderVersion === 1) {
            expect((yield* store.prepare(firstRelease, implementation())).value).toEqual({
              ...originalValue,
              future: "Written by version two",
            });
          } else {
            expect(
              yield* store.prepare(firstRelease, implementation()).pipe(Effect.flip),
            ).toMatchObject({ reason: "incompatible" });
          }
          expect(yield* persistedRows).toEqual(upgraded);
          const changedInitial = { ...initial, checksum: "d".repeat(64) };
          const rewrittenPrefix = declaration({ migrations: [changedInitial] });
          expect(
            yield* store
              .prepare(
                release(rewrittenPrefix, "rewritten-v1"),
                implementation(rewrittenPrefix, [
                  { ...changedInitial, migrate: () => Effect.succeed(originalValue) },
                ]),
              )
              .pipe(Effect.flip),
          ).toMatchObject({ reason: "history" });
          expect(yield* persistedRows).toEqual(upgraded);
          const changedFloor = {
            ...nextState,
            minimumReaderVersion: minimumReaderVersion === 1 ? 2 : 1,
          };
          expect(
            yield* store
              .prepare(
                release(changedFloor, "changed-reader-floor"),
                implementation(changedFloor, nextImplementation.migrations, upgradedSchema),
              )
              .pipe(Effect.flip),
          ).toMatchObject({ reason: "history" });
          expect(yield* persistedRows).toEqual(upgraded);
          yield* store.prepare(nextRelease, nextImplementation);
          expect(yield* persistedRows).toEqual(upgraded);
        }).pipe(Effect.provide(storageLayer(filename, false)));
        expect(upgradeRuns).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects changed migration identities and conflicting owners before writing data", () =>
    Effect.gen(function* () {
      const store = yield* FeatureStateStore.FeatureStateStore;
      const selected = release(declaration());
      yield* store.reserve(selection([selected]));
      yield* store.prepare(selected, implementation());
      const before = yield* persistedRows;
      for (const changed of [
        { ...initial, checksum: "d".repeat(64) },
        { ...initial, id: "renamed-initial" },
      ]) {
        const state = declaration({ migrations: [changed] });
        const changedRelease = release(state, "rewritten-history");
        expect(
          yield* store
            .prepare(
              changedRelease,
              implementation(state, [
                { ...changed, migrate: () => Effect.succeed({ text: "lost" }) },
              ]),
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "history" });
        expect(yield* persistedRows).toEqual(before);
      }
      const competing = release(declaration(), "other-v1", "example/other");
      expect(yield* store.reserve(selection([competing])).pipe(Effect.flip)).toMatchObject({
        reason: "ownership",
      });
      expect(yield* persistedRows).toEqual(before);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect.each(["upgrade", "adoption"] as const)(
    "rolls back an interrupted %s and retries the complete migration transaction",
    (mode) =>
      Effect.gen(function* () {
        const store = yield* FeatureStateStore.FeatureStateStore;
        const firstRelease = release(declaration());
        yield* store.reserve(selection([firstRelease]));
        if (mode === "upgrade") yield* store.prepare(firstRelease, implementation());
        const before = yield* persistedRows;
        const entered = yield* Deferred.make<void>();
        let interruptedAttempt = true;
        let upgradeRuns = 0;
        const state = declaration({ schemaVersion: 3, migrations: [initial, upgrade, third] });
        const selected = release(state);
        const nextImplementation = implementation(
          state,
          [
            { ...initial, migrate: () => Effect.succeed(originalValue) },
            {
              ...upgrade,
              migrate: (value) =>
                decodeRecord(value).pipe(
                  Effect.map((record) => {
                    upgradeRuns++;
                    return { ...record, future: "Atomic upgrade" };
                  }),
                ),
            },
            {
              ...third,
              migrate: (value) =>
                Effect.suspend(() =>
                  interruptedAttempt
                    ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.succeed(value),
                ),
            },
          ],
          upgradedSchema,
        );
        const source = {
          sourceId: "host.legacy-context",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          value: originalValue,
          migrations: [initial],
        };
        const prepare =
          mode === "adoption"
            ? store.adopt(selected, nextImplementation, source)
            : store.prepare(selected, nextImplementation);
        const fiber = yield* prepare.pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
        expect(yield* persistedRows).toEqual(before);
        expect(upgradeRuns).toBe(1);
        interruptedAttempt = false;
        expect((yield* prepare).value).toEqual({ ...originalValue, future: "Atomic upgrade" });
        expect(upgradeRuns).toBe(2);
        const committed = yield* persistedRows;
        expect(
          committed.migrations.map(({ migration_id, to_version }) => [migration_id, to_version]),
        ).toEqual([
          ["initial", 1],
          ["add-future-field", 2],
          ["finish-upgrade", 3],
        ]);
        expect(
          committed.adoptions.map(({ source_id, namespace }) => [source_id, namespace]),
        ).toEqual(mode === "adoption" ? [["host.legacy-context", "example.context"]] : []);
        yield* prepare;
        expect(yield* persistedRows).toEqual(committed);
        expect(upgradeRuns).toBe(2);
        if (mode === "adoption") {
          const reordered = {
            ...source,
            value: { opaque: originalValue.opaque, text: originalValue.text },
          };
          expect((yield* store.adopt(selected, nextImplementation, reordered)).value).toEqual({
            ...originalValue,
            future: "Atomic upgrade",
          });
          expect(yield* persistedRows).toEqual(committed);
          for (const conflicting of [
            { ...source, value: { ...originalValue, text: "Changed source" } },
            { ...source, sourceId: "host.other-context" },
          ]) {
            expect(
              yield* store.adopt(selected, nextImplementation, conflicting).pipe(Effect.flip),
            ).toMatchObject({ reason: "adoption" });
            expect(yield* persistedRows).toEqual(committed);
          }
          const otherState = { ...state, namespace: "example.other-context" };
          expect(
            yield* store
              .adopt(
                release(otherState),
                implementation(otherState, nextImplementation.migrations, upgradedSchema),
                source,
              )
              .pipe(Effect.flip),
          ).toMatchObject({ reason: "adoption" });
          expect(yield* persistedRows).toEqual(committed);
          expect(upgradeRuns).toBe(2);
        }
      }).pipe(Effect.scoped, Effect.provide(storageLayer())),
  );

  it.effect("requires explicit cleanup and preserves other owners and adoption provenance", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* FeatureStateStore.FeatureStateStore;
      const first = release(declaration());
      const otherState = declaration({ namespace: "example.unrelated" });
      const other = release(otherState, "other-v1", "example/unrelated");
      yield* store.reserve(selection([first, other]));
      const source = {
        sourceId: "host.retained-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        value: originalValue,
        migrations: [initial],
      };
      yield* store.adopt(first, implementation(), source);
      yield* store.prepare(other, implementation(otherState));
      yield* sql`CREATE TABLE unrelated_host_data (value TEXT NOT NULL)`;
      yield* sql`INSERT INTO unrelated_host_data VALUES ('host bytes')`;
      const before = yield* persistedRows;
      expect(
        yield* store
          .cleanup({ pluginId: other.pluginId, namespace: first.state.namespace })
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "ownership" });
      expect(yield* persistedRows).toEqual(before);
      yield* store.cleanup({ pluginId: first.pluginId, namespace: first.state.namespace });
      expect(yield* store.inspect(first.state.namespace)).toBeNull();
      expect((yield* store.inspect(other.state.namespace))?.value).toEqual(originalValue);
      expect(yield* sql`SELECT * FROM unrelated_host_data`).toEqual([{ value: "host bytes" }]);
      const cleaned = yield* persistedRows;
      expect(cleaned.adoptions).toEqual(before.adoptions);
      expect(cleaned.migrations).toEqual(
        before.migrations.filter((row) => row.namespace === other.state.namespace),
      );
      expect(cleaned.state).toContainEqual({
        namespace: first.state.namespace,
        plugin_id: first.pluginId,
        schema_version: 0,
        minimum_reader_version: 0,
        value_json: null,
      });
      expect(
        yield* store
          .reserve(selection([release(first.state, "claim", "example/new-owner")]))
          .pipe(Effect.flip),
      ).toMatchObject({ reason: "ownership" });
      expect(yield* store.adopt(first, implementation(), source).pipe(Effect.flip)).toMatchObject({
        reason: "missing-state",
      });
      expect(yield* persistedRows).toEqual(cleaned);
    }).pipe(Effect.provide(storageLayer())),
  );

  it.effect("reserves an unclaimed namespace only for the enabled plugin", () =>
    Effect.gen(function* () {
      const store = yield* FeatureStateStore.FeatureStateStore;
      const owner = release(declaration(), "owner-v1", "example/owner");
      const disabled = release(declaration(), "disabled-v1", "example/disabled");
      yield* store.reserve({
        format: 1,
        plugins: [
          { enabled: false, release: disabled },
          { enabled: true, release: owner },
        ],
      });
      expect((yield* store.prepare(owner, implementation())).pluginId).toBe(owner.pluginId);
      expect((yield* persistedRows).state).toEqual([
        expect.objectContaining({ namespace: "example.context", plugin_id: owner.pluginId }),
      ]);
    }).pipe(Effect.provide(storageLayer())),
  );
});
