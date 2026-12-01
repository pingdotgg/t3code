import * as Schema from "effect/Schema";

export const ExternalFileAppExtension = Schema.String.check(
  Schema.isPattern(/^\.[a-z0-9][a-z0-9_+-]{0,31}$/u),
);

export function normalizeExternalFileAppExtension(value: string): string | null {
  const extension = value.trim().toLowerCase().replace(/^\.?/u, ".");
  return /^\.[a-z0-9][a-z0-9_+-]{0,31}$/u.test(extension) ? extension : null;
}

export function externalFileAppExtensionForPath(path: string): string {
  const filename = path.split(/[\\/]/u).at(-1) ?? "";
  const dot = filename.lastIndexOf(".");
  return dot > 0 ? filename.slice(dot).toLowerCase() : "";
}

export const ExternalFileApps = Schema.Struct({
  fileManager: Schema.NullOr(Schema.String),
  byExtension: Schema.Record(ExternalFileAppExtension, Schema.String),
});
export type ExternalFileApps = typeof ExternalFileApps.Type;

export const EMPTY_EXTERNAL_FILE_APPS: ExternalFileApps = {
  fileManager: null,
  byExtension: {},
};

export const ConfigureExternalFileApp = Schema.Struct({
  extension: Schema.NullOr(ExternalFileAppExtension),
  reset: Schema.Boolean,
});
export type ConfigureExternalFileApp = typeof ConfigureExternalFileApp.Type;

export const OpenExternalFileApp = Schema.Struct({
  path: Schema.String,
  action: Schema.Literals(["open", "reveal"]),
});
export type OpenExternalFileApp = typeof OpenExternalFileApp.Type;

export const ExternalFileAppResult = Schema.Literals(["opened", "unconfigured", "failed"]);
export type ExternalFileAppResult = typeof ExternalFileAppResult.Type;
