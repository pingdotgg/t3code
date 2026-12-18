// oxlint-disable effecttsgo/node-builtin-import -- Adoption receipts fingerprint bounded JSON, without exposing a database or filesystem capability to plugins.
import * as NodeCrypto from "node:crypto";

import {
  decodeFeaturePluginSelection,
  validateFeatureReleaseState,
  type FeaturePluginRelease,
  type FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureStateDeclaration,
  FeatureStateJson,
  FeatureStateMigrationDeclaration,
  validateFeatureStateImplementation,
  type FeatureStateImplementation,
  type FeatureStateSnapshot,
} from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

class FeatureStateError extends Schema.TaggedError<
  FeatureStateError,
  { readonly brand: unique symbol }
>()("FeatureStateError", {
  operation: Schema.Literals(["reserve", "prepare", "adopt", "inspect", "cleanup"]),
  namespace: Schema.String,
  reason: Schema.Literals([
    "ownership",
    "history",
    "incompatible",
    "missing-state",
    "invalid-state",
    "existing-state",
    "adoption",
    "storage",
  ]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `Feature state ${this.operation} failed (${this.reason}).`;
  }
}

const StateRow = Schema.Struct({
  namespace: FeatureStateDeclaration.fields.namespace,
  pluginId: Schema.String,
  schemaVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  minimumReaderVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  valueJson: Schema.NullOr(Schema.String),
});
const Adoption = Schema.Struct({
  sourceId: FeatureStateDeclaration.fields.namespace,
  schemaVersion: FeatureStateDeclaration.fields.schemaVersion,
  minimumReaderVersion: FeatureStateDeclaration.fields.minimumReaderVersion,
  value: FeatureStateJson,
  migrations: Schema.Array(FeatureStateMigrationDeclaration),
});
type FeatureStateAdoption = typeof Adoption.Type;

export class FeatureStateStore extends Context.Service<
  FeatureStateStore,
  {
    readonly reserve: (selection: FeaturePluginSelection) => Effect.Effect<void, FeatureStateError>;
    readonly prepare: (
      release: FeaturePluginRelease,
      implementation: FeatureStateImplementation,
    ) => Effect.Effect<FeatureStateSnapshot, FeatureStateError>;
    readonly adopt: (
      release: FeaturePluginRelease,
      implementation: FeatureStateImplementation,
      source: FeatureStateAdoption,
    ) => Effect.Effect<FeatureStateSnapshot, FeatureStateError>;
    readonly inspect: (
      namespace: string,
    ) => Effect.Effect<FeatureStateSnapshot | null, FeatureStateError>;
    readonly cleanup: (owner: {
      readonly pluginId: string;
      readonly namespace: string;
    }) => Effect.Effect<void, FeatureStateError>;
  }
>()("t3/plugins/FeatureStateStore") {}

const decodeJson = Schema.decodeUnknownEffect(FeatureStateJson);
const decodeStoredJson = Schema.decodeUnknownEffect(Schema.fromJsonString(FeatureStateJson));
const encodeStoredJson = Schema.encodeEffect(Schema.fromJsonString(FeatureStateJson));
const decodeAdoption = Schema.decodeUnknownEffect(Adoption);
const encodeSource = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const isFeatureStateError = Schema.is(FeatureStateError);

function freezeJson(value: FeatureStateJson): FeatureStateJson {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freezeJson(nested);
    Object.freeze(value);
  }
  return value;
}

function canonicalizeJson(value: FeatureStateJson): FeatureStateJson {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, nested]) => [key, canonicalizeJson(nested)]),
    );
  }
  return value;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const readRows = SqlSchema.findAll({
    Request: Schema.String,
    Result: StateRow,
    execute: (namespace) => sql`
      SELECT namespace, plugin_id AS "pluginId", schema_version AS "schemaVersion",
        minimum_reader_version AS "minimumReaderVersion", value_json AS "valueJson"
      FROM plugin_feature_state WHERE namespace = ${namespace}
    `,
  });
  const readReceipts = SqlSchema.findAll({
    Request: Schema.String,
    Result: FeatureStateMigrationDeclaration,
    execute: (namespace) => sql`
      SELECT migration_id AS id, checksum, from_version AS "fromVersion",
        to_version AS "toVersion"
      FROM plugin_feature_state_migrations WHERE namespace = ${namespace} ORDER BY to_version
    `,
  });
  const mapError =
    (operation: FeatureStateError["operation"], namespace: string) => (cause: unknown) =>
      isFeatureStateError(cause)
        ? cause
        : new FeatureStateError({ operation, namespace, reason: "storage", cause });

  const reserveOwner = Effect.fn("FeatureStateStore.reserveOwner")(function* (
    pluginId: string,
    namespace: string,
    operation: FeatureStateError["operation"],
  ) {
    yield* sql`
      INSERT INTO plugin_feature_state (namespace, plugin_id) VALUES (${namespace}, ${pluginId})
      ON CONFLICT (namespace) DO NOTHING
    `;
    const [row] = yield* readRows(namespace);
    if (row === undefined || row.pluginId !== pluginId) {
      return yield* new FeatureStateError({ operation, namespace, reason: "ownership" });
    }
    return row;
  });

  const validateHistory = Effect.fn("FeatureStateStore.validateHistory")(function* (
    row: typeof StateRow.Type,
    receipts: ReadonlyArray<FeatureStateMigrationDeclaration>,
    operation: FeatureStateError["operation"],
    declaration?: FeatureStateDeclaration,
  ) {
    const ids = new Set<string>();
    if (
      receipts.length !== row.schemaVersion ||
      row.minimumReaderVersion > row.schemaVersion ||
      (row.schemaVersion === 0
        ? row.valueJson !== null || row.minimumReaderVersion !== 0
        : row.valueJson === null || row.minimumReaderVersion === 0)
    ) {
      return yield* new FeatureStateError({
        operation,
        namespace: row.namespace,
        reason: "history",
      });
    }
    for (const [index, receipt] of receipts.entries()) {
      const expected = declaration?.migrations[index];
      if (
        receipt.fromVersion !== index ||
        receipt.toVersion !== index + 1 ||
        ids.has(receipt.id) ||
        (expected !== undefined &&
          (receipt.id !== expected.id ||
            receipt.checksum !== expected.checksum ||
            receipt.fromVersion !== expected.fromVersion ||
            receipt.toVersion !== expected.toVersion))
      ) {
        return yield* new FeatureStateError({
          operation,
          namespace: row.namespace,
          reason: "history",
        });
      }
      ids.add(receipt.id);
    }
  });

  const prepareInTransaction = Effect.fn("FeatureStateStore.prepareInTransaction")(function* (
    release: FeaturePluginRelease,
    implementation: FeatureStateImplementation,
    operation: "prepare" | "adopt",
  ) {
    const declaration = yield* Effect.try({
      try: () => {
        validateFeatureReleaseState(release);
        if (release.state === undefined) throw new Error("The feature has no state declaration.");
        validateFeatureStateImplementation(implementation, release.state);
        return release.state;
      },
      catch: (cause) =>
        new FeatureStateError({
          operation,
          namespace: release.state?.namespace ?? "undeclared",
          reason: "invalid-state",
          cause,
        }),
    });
    const namespace = declaration.namespace;
    const row = yield* reserveOwner(release.pluginId, namespace, operation);
    const receipts = yield* readReceipts(namespace);
    yield* validateHistory(row, receipts, operation, declaration);
    if (
      row.schemaVersion === declaration.schemaVersion &&
      row.minimumReaderVersion !== declaration.minimumReaderVersion
    ) {
      return yield* new FeatureStateError({ operation, namespace, reason: "history" });
    }
    if (
      row.schemaVersion > declaration.schemaVersion &&
      declaration.schemaVersion < row.minimumReaderVersion
    ) {
      return yield* new FeatureStateError({ operation, namespace, reason: "incompatible" });
    }
    let value =
      row.valueJson === null
        ? null
        : yield* decodeStoredJson(row.valueJson).pipe(
            Effect.mapError(
              (cause) =>
                new FeatureStateError({ operation, namespace, reason: "invalid-state", cause }),
            ),
          );
    let schemaVersion = row.schemaVersion;
    let minimumReaderVersion = row.minimumReaderVersion;
    for (const migration of implementation.migrations.slice(row.schemaVersion)) {
      // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The host validates the remote migration result and wraps its unknown error at this boundary.
      const migrated = yield* Effect.suspend(() => migration.migrate(freezeJson(value))).pipe(
        Effect.mapError(
          (cause) =>
            new FeatureStateError({ operation, namespace, reason: "invalid-state", cause }),
        ),
      );
      value = yield* decodeJson(migrated).pipe(
        Effect.mapError(
          (cause) =>
            new FeatureStateError({ operation, namespace, reason: "invalid-state", cause }),
        ),
      );
      schemaVersion = migration.toVersion;
      yield* sql`
        INSERT INTO plugin_feature_state_migrations
          (namespace, migration_id, checksum, from_version, to_version, release_id)
        VALUES (${namespace}, ${migration.id}, ${migration.checksum}, ${migration.fromVersion},
          ${migration.toVersion}, ${release.releaseId})
      `;
    }
    value = freezeJson(value);
    // oxlint-disable-next-line t3code/no-inline-schema-compile -- This schema belongs to the admitted remote release and is unavailable until state preparation.
    yield* Schema.decodeEffect(implementation.schema)(value).pipe(
      Effect.mapError(
        (cause) => new FeatureStateError({ operation, namespace, reason: "invalid-state", cause }),
      ),
    );
    if (schemaVersion > row.schemaVersion) {
      minimumReaderVersion = declaration.minimumReaderVersion;
      const valueJson = yield* encodeStoredJson(value);
      yield* sql`
        UPDATE plugin_feature_state SET schema_version = ${schemaVersion},
          minimum_reader_version = ${minimumReaderVersion}, value_json = ${valueJson}
        WHERE namespace = ${namespace} AND plugin_id = ${release.pluginId}
      `;
    }
    return Object.freeze({
      pluginId: row.pluginId,
      namespace,
      schemaVersion,
      minimumReaderVersion,
      value,
    });
  });

  return FeatureStateStore.of({
    reserve: Effect.fn("FeatureStateStore.reserve")(
      function* (input) {
        const selection = yield* Effect.try({
          try: () => decodeFeaturePluginSelection(input),
          catch: (cause) =>
            new FeatureStateError({
              operation: "reserve",
              namespace: "selection",
              reason: "invalid-state",
              cause,
            }),
        });
        const owners = selection.plugins.flatMap(({ enabled, release }) =>
          enabled && release.state !== undefined
            ? [{ pluginId: release.pluginId, namespace: release.state.namespace }]
            : [],
        );
        if (owners.length === 0) return;
        yield* sql.withTransaction(
          Effect.forEach(
            owners,
            ({ pluginId, namespace }) => reserveOwner(pluginId, namespace, "reserve"),
            { discard: true },
          ),
        );
      },
      Effect.mapError(mapError("reserve", "selection")),
    ),

    prepare: Effect.fn("FeatureStateStore.prepare")(function (release, implementation) {
      return sql
        .withTransaction(prepareInTransaction(release, implementation, "prepare"))
        .pipe(Effect.mapError(mapError("prepare", release.state?.namespace ?? "undeclared")));
    }),

    adopt: Effect.fn("FeatureStateStore.adopt")(function* (release, implementation, input) {
      const namespace = release.state?.namespace ?? "undeclared";
      const { source, sourceBytes } = yield* Effect.gen(function* () {
        const source = yield* decodeAdoption(input);
        const sourceBytes = yield* encodeSource(canonicalizeJson(source));
        return { source, sourceBytes };
      }).pipe(
        Effect.mapError(
          (cause) =>
            new FeatureStateError({ operation: "adopt", namespace, reason: "adoption", cause }),
        ),
      );
      const sourceChecksum = NodeCrypto.createHash("sha256").update(sourceBytes).digest("hex");
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* reserveOwner(release.pluginId, namespace, "adopt");
            const existing = yield* sql<{
              readonly sourceId: string;
              readonly sourceChecksum: string;
              readonly namespace: string;
              readonly pluginId: string;
            }>`
              SELECT source_id AS "sourceId", source_checksum AS "sourceChecksum",
                namespace, plugin_id AS "pluginId"
              FROM plugin_feature_state_adoptions
              WHERE source_id = ${source.sourceId} OR namespace = ${namespace}
            `;
            if (existing.length > 0) {
              const receipt = existing[0]!;
              if (
                existing.length !== 1 ||
                receipt.sourceId !== source.sourceId ||
                receipt.sourceChecksum !== sourceChecksum ||
                receipt.namespace !== namespace ||
                receipt.pluginId !== release.pluginId
              ) {
                return yield* new FeatureStateError({
                  operation: "adopt",
                  namespace,
                  reason: "adoption",
                });
              }
              if (row.schemaVersion === 0)
                return yield* new FeatureStateError({
                  operation: "adopt",
                  namespace,
                  reason: "missing-state",
                });
              return yield* prepareInTransaction(release, implementation, "adopt");
            }
            if (row.schemaVersion !== 0) {
              return yield* new FeatureStateError({
                operation: "adopt",
                namespace,
                reason: "existing-state",
              });
            }
            const valueJson = yield* encodeStoredJson(source.value);
            yield* validateHistory(
              {
                ...row,
                schemaVersion: source.schemaVersion,
                minimumReaderVersion: source.minimumReaderVersion,
                valueJson,
              },
              source.migrations,
              "adopt",
              release.state,
            );
            yield* sql`
              UPDATE plugin_feature_state SET schema_version = ${source.schemaVersion},
                minimum_reader_version = ${source.minimumReaderVersion}, value_json = ${valueJson}
              WHERE namespace = ${namespace}
            `;
            for (const migration of source.migrations) {
              yield* sql`
                INSERT INTO plugin_feature_state_migrations
                  (namespace, migration_id, checksum, from_version, to_version, release_id)
                VALUES (${namespace}, ${migration.id}, ${migration.checksum}, ${migration.fromVersion},
                  ${migration.toVersion}, ${release.releaseId})
              `;
            }
            yield* sql`
              INSERT INTO plugin_feature_state_adoptions
                (source_id, source_checksum, namespace, plugin_id, release_id)
              VALUES (${source.sourceId}, ${sourceChecksum}, ${namespace}, ${release.pluginId}, ${release.releaseId})
            `;
            return yield* prepareInTransaction(release, implementation, "adopt");
          }),
        )
        .pipe(Effect.mapError(mapError("adopt", namespace)));
    }),

    inspect: Effect.fn("FeatureStateStore.inspect")(function (namespace) {
      return sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* readRows(namespace);
            if (row === undefined) return null;
            yield* validateHistory(row, yield* readReceipts(namespace), "inspect");
            if (row.valueJson === null) return null;
            const value = yield* decodeStoredJson(row.valueJson);
            return Object.freeze({
              pluginId: row.pluginId,
              namespace: row.namespace,
              schemaVersion: row.schemaVersion,
              minimumReaderVersion: row.minimumReaderVersion,
              value: freezeJson(value),
            });
          }),
        )
        .pipe(NodeSqliteClient.readOnly, Effect.mapError(mapError("inspect", namespace)));
    }),

    cleanup: Effect.fn("FeatureStateStore.cleanup")(function ({ pluginId, namespace }) {
      return sql
        .withTransaction(
          Effect.gen(function* () {
            const [row] = yield* readRows(namespace);
            if (row === undefined) return;
            if (row.pluginId !== pluginId) {
              return yield* new FeatureStateError({
                operation: "cleanup",
                namespace,
                reason: "ownership",
              });
            }
            yield* sql`DELETE FROM plugin_feature_state_migrations WHERE namespace = ${namespace}`;
            yield* sql`UPDATE plugin_feature_state SET schema_version = 0, minimum_reader_version = 0, value_json = NULL WHERE namespace = ${namespace}`;
          }),
        )
        .pipe(Effect.asVoid, Effect.mapError(mapError("cleanup", namespace)));
    }),
  });
});

export const layer = Layer.effect(FeatureStateStore, make);
