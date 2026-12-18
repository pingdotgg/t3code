import * as Migrator from "effect/sql/Migrator";

export const federationEntries = [
  [
    134,
    "FeaturePluginState",
    () => import("./FederationMigrations/134_FeaturePluginState.ts"),
    ["plugin_feature_state", "plugin_feature_state_migrations", "plugin_feature_state_adoptions"],
  ],
] as const;

export const federationManifest = federationEntries.map(([id, name]) => [id, name] as const);
export const federationTable = "federation_sql_migrations";

export type MigrationRow = { readonly id: number; readonly name: string };

// Preflight and startup must recognize the same schema, including names SQLite matches case-insensitively.
export const migrationSchemaSql = `SELECT lower(name) AS name, type FROM sqlite_schema
  WHERE type IN ('table', 'view')`;

export function migrationSchemaError(
  schema: ReadonlyMap<string, string>,
  core: ReadonlyArray<MigrationRow>,
  federation: ReadonlyArray<MigrationRow> | undefined,
) {
  const badState = (message: string) => new Migrator.MigrationError({ kind: "BadState", message });
  for (const ledger of ["effect_sql_migrations", federationTable]) {
    if (schema.has(ledger) && schema.get(ledger) !== "table") {
      return badState(`Expected a migration table at ${ledger}.`);
    }
  }
  if (
    !core.length &&
    [...schema.keys()].some((name) => /^(orchestration_|projection_)/.test(name))
  ) {
    return badState("This database has an orchestration schema without a migration history.");
  }
  if (new Set(core.map(({ id }) => id)).size !== core.length) {
    return badState("Duplicate migration id in effect_sql_migrations.");
  }
  // The upstream pilot started a separate ledger at 134. A mixed history cannot
  // be split here without reassigning ids already used by this fork.
  const base = core.find(({ id }) => id === 134);
  if (base?.name === "FeaturePluginState") {
    return badState(
      "Unsupported mixed migration history with 134_FeaturePluginState in effect_sql_migrations.",
    );
  }
  if (federation !== undefined && !base) {
    return badState("Federation history without its base migration history.");
  }
  for (const [index, { id, name }] of (federation ?? []).entries()) {
    const entry = federationEntries[index];
    if (!entry || entry[0] !== id || entry[1] !== name) {
      return badState(`Unsupported federation migration ${id}_${name}.`);
    }
  }
  for (const [index, [, , , required]] of federationEntries.entries()) {
    const applied = index < (federation?.length ?? 0);
    for (const table of required) {
      if (applied ? schema.get(table) !== "table" : schema.has(table)) {
        return badState(`The federation migration history disagrees with the schema for ${table}.`);
      }
    }
  }
}
