import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MigrationTrack = Schema.Literals(["akcode", "t3code"]);
export type MigrationTrack = typeof MigrationTrack.Type;

export const MigrationDataDirSource = Schema.Literals(["flag", "env", "pointer", "default"]);
export type MigrationDataDirSource = typeof MigrationDataDirSource.Type;

export const ServerMigrationStatus = Schema.Struct({
  activeTrack: MigrationTrack,
  migratedAt: Schema.NullOr(Schema.String),
  baseDir: Schema.String,
  stateDir: Schema.String,
  defaultBaseDir: Schema.String,
  dataDirSource: MigrationDataDirSource,
  pointerBaseDir: Schema.NullOr(Schema.String),
  envOverrideActive: Schema.Boolean,
  serviceEnvExists: Schema.Boolean,
  akcodeCliLinked: Schema.Boolean,
  restartRecommended: Schema.Boolean,
});
export type ServerMigrationStatus = typeof ServerMigrationStatus.Type;

export const ServerMigrateTrackInput = Schema.Struct({
  track: MigrationTrack,
});
export type ServerMigrateTrackInput = typeof ServerMigrateTrackInput.Type;

export const ServerMoveDataDirectoryInput = Schema.Struct({
  targetBaseDir: Schema.optionalKey(TrimmedNonEmptyString),
  copyExisting: Schema.optionalKey(Schema.Boolean),
  resetToDefault: Schema.optionalKey(Schema.Boolean),
});
export type ServerMoveDataDirectoryInput = typeof ServerMoveDataDirectoryInput.Type;

export const ServerMoveDataDirectoryResult = Schema.Struct({
  status: ServerMigrationStatus,
  destinationBaseDir: Schema.String,
  createdDirectory: Schema.Boolean,
  copiedEntries: Schema.Number,
  usedExistingData: Schema.Boolean,
  restartRequired: Schema.Boolean,
});
export type ServerMoveDataDirectoryResult = typeof ServerMoveDataDirectoryResult.Type;

export class ServerMigrationError extends Schema.TaggedError<ServerMigrationError>()(
  "ServerMigrationError",
  {
    operation: Schema.Literals(["status", "migrate-track", "move-data-dir"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
