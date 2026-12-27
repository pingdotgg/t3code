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
  platform: Schema.optionalKey(Schema.String),
  isArchLinux: Schema.optionalKey(Schema.Boolean),
  aurHelper: Schema.optionalKey(Schema.NullOr(Schema.Literals(["yay", "paru"]))),
  desktopLauncherInstalled: Schema.optionalKey(Schema.Boolean),
  desktopLauncherPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  appImagePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
  headlessRuntimeInstalled: Schema.optionalKey(Schema.Boolean),
  headlessServiceDetected: Schema.optionalKey(Schema.Boolean),
  shellProgressInstalled: Schema.optionalKey(Schema.Boolean),
  shellProgressFiles: Schema.optionalKey(Schema.Array(Schema.String)),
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

export const ServerLinuxDesktopLauncherInput = Schema.Struct({
  action: Schema.Literals(["install", "uninstall"]),
  appImagePath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ServerLinuxDesktopLauncherInput = typeof ServerLinuxDesktopLauncherInput.Type;

export const ServerLinuxDesktopLauncherResult = Schema.Struct({
  status: ServerMigrationStatus,
  installed: Schema.Boolean,
  desktopEntryPath: Schema.String,
  installedAppImagePath: Schema.NullOr(Schema.String),
  iconPath: Schema.NullOr(Schema.String),
});
export type ServerLinuxDesktopLauncherResult = typeof ServerLinuxDesktopLauncherResult.Type;

export const ServerHeadlessRuntimeInput = Schema.Struct({
  version: Schema.optionalKey(TrimmedNonEmptyString),
  restartService: Schema.optionalKey(Schema.Boolean),
});
export type ServerHeadlessRuntimeInput = typeof ServerHeadlessRuntimeInput.Type;

export const ServerHeadlessRuntimeResult = Schema.Struct({
  status: ServerMigrationStatus,
  version: Schema.String,
  akcodeBinPath: Schema.String,
  serviceUnitPath: Schema.NullOr(Schema.String),
  serviceRestarted: Schema.Boolean,
  aurCommand: Schema.NullOr(Schema.String),
});
export type ServerHeadlessRuntimeResult = typeof ServerHeadlessRuntimeResult.Type;

export const ServerShellProgressInput = Schema.Struct({
  action: Schema.Literals(["install", "uninstall"]),
});
export type ServerShellProgressInput = typeof ServerShellProgressInput.Type;

export const ServerShellProgressResult = Schema.Struct({
  status: ServerMigrationStatus,
  installed: Schema.Boolean,
  updatedFiles: Schema.Array(Schema.String),
});
export type ServerShellProgressResult = typeof ServerShellProgressResult.Type;

export class ServerMigrationError extends Schema.TaggedError<ServerMigrationError>()(
  "ServerMigrationError",
  {
    operation: Schema.Literals([
      "status",
      "migrate-track",
      "move-data-dir",
      "linux-desktop-launcher",
      "headless-runtime",
      "shell-progress",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
