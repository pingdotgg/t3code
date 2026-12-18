import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/),
);
const Version = Schema.Int.check(Schema.isGreaterThan(0));

export const FeatureStateJson = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 262_144,
    { message: "Feature state exceeds the size limit." },
  ),
);
export type FeatureStateJson = typeof FeatureStateJson.Type;

export const FeatureStateMigrationDeclaration = Schema.Struct({
  id: Identifier,
  checksum: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  fromVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  toVersion: Version,
});
export type FeatureStateMigrationDeclaration = typeof FeatureStateMigrationDeclaration.Type;

export const FeatureStateDeclaration = Schema.Struct({
  scope: Schema.Literal("environment"),
  namespace: Identifier,
  schemaVersion: Version,
  minimumReaderVersion: Version,
  migrations: Schema.NonEmptyArray(FeatureStateMigrationDeclaration),
});
export type FeatureStateDeclaration = typeof FeatureStateDeclaration.Type;

export interface FeatureStateMigration extends FeatureStateMigrationDeclaration {
  readonly migrate: (value: FeatureStateJson | null) => Effect.Effect<unknown, unknown>;
}

export interface FeatureStateImplementation {
  readonly declaration: FeatureStateDeclaration;
  readonly schema: Schema.Codec<unknown, unknown>;
  readonly migrations: ReadonlyArray<FeatureStateMigration>;
}

export interface FeatureStateSnapshot {
  readonly pluginId: string;
  readonly namespace: string;
  readonly schemaVersion: number;
  readonly minimumReaderVersion: number;
  readonly value: FeatureStateJson;
}

export class FeatureState extends Context.Service<
  FeatureState,
  { readonly snapshot: FeatureStateSnapshot }
>()("@t3tools/plugin-api/featureState") {}

export function validateFeatureStateDeclaration(declaration: FeatureStateDeclaration): void {
  if (declaration.minimumReaderVersion > declaration.schemaVersion) {
    throw new Error("Feature state has an invalid reader compatibility floor.");
  }
  const ids = new Set<string>();
  for (const [index, migration] of declaration.migrations.entries()) {
    if (
      migration.fromVersion !== index ||
      migration.toVersion !== index + 1 ||
      ids.has(migration.id)
    ) {
      throw new Error("Feature state migration history must be unique and contiguous from zero.");
    }
    ids.add(migration.id);
  }
  if (declaration.migrations.length !== declaration.schemaVersion) {
    throw new Error("Feature state migration history does not reach its schema version.");
  }
}

const Implementation = Schema.Struct({
  declaration: FeatureStateDeclaration,
  schema: Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
    Schema.isSchema(value),
  ),
  migrations: Schema.Array(
    Schema.Struct({
      ...FeatureStateMigrationDeclaration.fields,
      migrate: Schema.declare((value): value is FeatureStateMigration["migrate"] =>
        Predicate.isFunction(value),
      ),
    }),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation);

export function validateFeatureStateImplementation(
  input: unknown,
  declaration: FeatureStateDeclaration,
): FeatureStateImplementation {
  validateFeatureStateDeclaration(declaration);
  const implementation = decodeImplementation(input);
  if (
    implementation.declaration.scope !== declaration.scope ||
    implementation.declaration.namespace !== declaration.namespace ||
    implementation.declaration.schemaVersion !== declaration.schemaVersion ||
    implementation.declaration.minimumReaderVersion !== declaration.minimumReaderVersion ||
    implementation.declaration.migrations.length !== declaration.migrations.length ||
    implementation.migrations.length !== declaration.migrations.length
  ) {
    throw new Error("Feature state implementation differs from its release declaration.");
  }
  for (const [index, expected] of declaration.migrations.entries()) {
    for (const actual of [
      implementation.declaration.migrations[index]!,
      implementation.migrations[index]!,
    ]) {
      if (
        actual.id !== expected.id ||
        actual.checksum !== expected.checksum ||
        actual.fromVersion !== expected.fromVersion ||
        actual.toVersion !== expected.toVersion
      ) {
        throw new Error("Feature state implementation has a different migration history.");
      }
    }
  }
  return implementation;
}
