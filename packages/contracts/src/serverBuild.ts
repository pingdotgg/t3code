import * as Schema from "effect/Schema";

/**
 * How a server was built (fork): `zone`, a release Ultra's deploy built for a zone from a commit of main; `desk`, the Mac
 * app's server (Invincible Desk), built for a `v*-inv.*` release; `dev`, anything else, such as a checkout run from
 * source.
 */
export const ServerBuildKind = Schema.Literals(["zone", "desk", "dev"]);
export type ServerBuildKind = typeof ServerBuildKind.Type;

/** A full commit id: SHA-1's 40 hex digits, or SHA-256's 64. */
export const ServerBuildCommit = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
);

/**
 * Which build a server runs, as its descriptor says (`build`): the commit it was built from and when, null where that
 * isn't known (a dev checkout's build time; a copy's commit that no one stamped). Older servers don't say.
 */
export const ServerBuild = Schema.Struct({
  kind: ServerBuildKind,
  commit: Schema.NullOr(ServerBuildCommit),
  /** An ISO 8601 time in UTC, to the second. */
  builtAt: Schema.NullOr(
    Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/)),
  ),
});
export type ServerBuild = typeof ServerBuild.Type;
