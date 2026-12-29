import * as Schema from "effect/Schema";

export const DESIGN_CATALOG_REPOSITORY = "21ar/open-ui";
export const DESIGN_CATALOG_BRANCH = "main";

export const DesignCatalogKind = Schema.Literals(["shot", "appsite", "motion"]);
export type DesignCatalogKind = typeof DesignCatalogKind.Type;

const Groups = Schema.Struct({
  gestures: Schema.Array(Schema.String),
  patterns: Schema.Array(Schema.String),
  effects: Schema.Array(Schema.String),
  elements: Schema.Array(Schema.String),
});

/** One recorded interaction, app site or motion piece, reduced to what search and display need. */
export const DesignCatalogEntry = Schema.Struct({
  /** The ten-digit reference code; the canonical identifier. */
  code: Schema.String,
  kind: DesignCatalogKind,
  /** The source ID, kept as a string because it has leading zeros. */
  source: Schema.String,
  title: Schema.String,
  app: Schema.String,
  category: Schema.optionalKey(Schema.String),
  tags: Schema.Array(Schema.String),
  groups: Schema.optionalKey(Groups),
  summary: Schema.String,
  behavior: Schema.String,
  /** Repository path under `library/`. */
  poster: Schema.optionalKey(Schema.String),
  video: Schema.optionalKey(Schema.String),
  /** Where the recording was first published, when the index names it. */
  sourceVideo: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  seconds: Schema.optionalKey(Schema.Number),
  /** Repository path of this entry's DESIGN.md. */
  guide: Schema.String,
});
export type DesignCatalogEntry = typeof DesignCatalogEntry.Type;

export const DesignCatalogApp = Schema.Struct({
  name: Schema.String,
  code: Schema.optionalKey(Schema.String),
  category: Schema.optionalKey(Schema.String),
  intro: Schema.optionalKey(Schema.String),
  /** Repository path of the app's DESIGN.md. */
  guide: Schema.String,
});
export type DesignCatalogApp = typeof DesignCatalogApp.Type;

export const DesignCatalog = Schema.Struct({
  version: Schema.Literal(1),
  /** The commit every URL and guide of this catalog is pinned to. */
  revision: Schema.String,
  fetchedAt: Schema.Number,
  entries: Schema.Array(DesignCatalogEntry),
  apps: Schema.Array(DesignCatalogApp),
});
export type DesignCatalog = typeof DesignCatalog.Type;

/** Why a catalog read did not return what was asked; the message says what to do next. */
export class DesignCatalogError extends Schema.TaggedError<DesignCatalogError>()(
  "DesignCatalogError",
  {
    reason: Schema.Literals([
      "off",
      "downloading",
      "offline",
      "not-found",
      "invalid-input",
      "unavailable",
    ]),
    message: Schema.String,
  },
) {}

export const KIND_LABEL: Readonly<Record<DesignCatalogKind, string>> = {
  shot: "shot",
  appsite: "app site",
  motion: "motion",
};
