import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";
import { SPACE_BOOKMARK_LIMITS, spaceBookmarkPreviewFields } from "./spacesBlockKinds.ts";
import { SpacePageId } from "./spacesCore.ts";

export const SPACE_BACKLINKS_LISTED = 50;
export const SPACE_BACKLINKS_COUNT_MAX = 1000;

export const SpacePageBacklinksInput = Schema.Struct({
  environmentId: EnvironmentId,
  pageId: SpacePageId,
});
export type SpacePageBacklinksInput = typeof SpacePageBacklinksInput.Type;

export const SpaceBookmarkPreviewInput = Schema.Struct({
  environmentId: EnvironmentId,
  url: Schema.String.check(Schema.isMaxLength(SPACE_BOOKMARK_LIMITS.maxUrlChars)),
});
export type SpaceBookmarkPreviewInput = typeof SpaceBookmarkPreviewInput.Type;

export const SpaceBookmarkPreviewResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok"), ...spaceBookmarkPreviewFields }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: Schema.Literals([
      "invalid_url",
      "blocked",
      "timeout",
      "not_html",
      "too_large",
      "failed",
      "busy",
    ]),
  }),
]);
export type SpaceBookmarkPreviewResult = typeof SpaceBookmarkPreviewResult.Type;
