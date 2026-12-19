import * as Schema from "effect/Schema";

/**
 * A desktop build made from a git checkout can update itself by rebuilding from that checkout.
 * The build writes this file into the app's resources; `scripts/source-update.ts` and the
 * desktop's SourceUpdater read it.
 */
export const SOURCE_UPDATE_CONFIG_FILE = "source-update.json";

export const DEFAULT_SOURCE_UPDATE_REMOTE = "origin";
export const DEFAULT_SOURCE_UPDATE_BRANCH = "main";
export const DEFAULT_SOURCE_UPDATE_BUILD =
  "node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch {arch} --output-dir {outputDir}";
export const DEFAULT_SOURCE_UPDATE_INSTALL = "pnpm install --frozen-lockfile";

export const SourceUpdateConfig = Schema.Struct({
  /** Absolute path of the git checkout the app was built from. */
  checkout: Schema.String,
  /** Remote and branch whose new commits count as an update. */
  remote: Schema.optionalKey(Schema.String),
  branch: Schema.optionalKey(Schema.String),
  /** Where the build writes its artifacts; each rebuilt app is staged in its own `<outputDir>/app-<id>` directory. */
  outputDir: Schema.String,
  /**
   * Builds the artifacts in the checkout. `{arch}`, `{outputDir}` and `{version}` are filled in,
   * each as one shell-quoted word, so leave them unquoted.
   */
  build: Schema.optionalKey(Schema.String),
  /** Installs dependencies when the incoming commits change a manifest or the lockfile. */
  install: Schema.optionalKey(Schema.String),
  /** Each runs on the staged app with `{app}` filled in as a quoted word; a failure stops the update. */
  verify: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Git pathspecs a person must read first: an incoming change under one stops the update. */
  reviewPaths: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Login shell that runs the commands, so the user's PATH applies; `$SHELL` by default. */
  shell: Schema.optionalKey(Schema.String),
  /** Names the source in update copy, as in "Check for Trogon fork updates". */
  label: Schema.optionalKey(Schema.String),
});
export type SourceUpdateConfig = typeof SourceUpdateConfig.Type;
export const SourceUpdateConfigJson = Schema.fromJsonString(SourceUpdateConfig);

const SOURCE_BUILD_VERSION = /^(.+)-source\.(\d{8})\.(\d+)$/;

/**
 * `<base>-source.<UTC day of the commit>.<commits in its history>`. The suffix keeps the build on
 * the stable update channel while telling two builds of the same base version apart.
 */
export function sourceBuildVersion(
  baseVersion: string,
  commitDate: Date,
  commitCount: number,
): string {
  const day = commitDate.toISOString().slice(0, 10).replaceAll("-", "");
  return `${baseVersion}-source.${day}.${commitCount}`;
}

export function isSourceBuildVersion(version: string): boolean {
  return SOURCE_BUILD_VERSION.test(version);
}

const REMOTE_URL =
  /^(?:(?:https?|ssh):\/\/(?:[^@/]+@)?|(?:[^@/]+@))([^/:]+)[/:](.+?)(?:\.git)?\/?$/;

/** The web page of a commit on the forge a remote points at; none for a local path remote. */
export function commitUrlOfRemote(remoteUrl: string, sha: string): string | undefined {
  const match = REMOTE_URL.exec(remoteUrl.trim());
  if (!match) return undefined;
  const [, host, path] = match;
  return `https://${host}/${path}/commit/${sha}`;
}

/** The JSON lines `scripts/source-update.ts` prints on stdout; every other line is a log line. */
export const SourceUpdateMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("progress"),
    percent: Schema.Number,
    step: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("up-to-date"), target: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("update"),
    target: Schema.String,
    version: Schema.String,
    releaseDate: Schema.String,
    releaseNotes: Schema.String,
    commitCount: Schema.Number,
    /** The target commit on the remote's forge, when the remote is a URL. */
    url: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("built"),
    app: Schema.String,
    version: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
export type SourceUpdateMessage = typeof SourceUpdateMessage.Type;
export const SourceUpdateMessageJson = Schema.fromJsonString(SourceUpdateMessage);
