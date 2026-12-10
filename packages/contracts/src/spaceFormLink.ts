import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SpaceBlockId, SpacePageId, SpaceViewId } from "./spaces.ts";

/**
 * A form link lets anyone holding it fill in one form view of a database block, and nothing else.
 * Its credential is `f.<linkId>.<signature>`, a separate signing domain from page shares, so it
 * can never read a page.
 */
export const SPACE_FORM_LINK_CREDENTIAL_PREFIX = "f.";

export const SpaceFormLinkId = TrimmedNonEmptyString.pipe(Schema.brand("SpaceFormLinkId"));
export type SpaceFormLinkId = typeof SpaceFormLinkId.Type;

export const SpaceFormLinkTarget = Schema.Struct({
  pageId: SpacePageId,
  blockId: SpaceBlockId,
  viewId: SpaceViewId,
});
export type SpaceFormLinkTarget = typeof SpaceFormLinkTarget.Type;

export const SpaceFormLink = Schema.Struct({
  id: SpaceFormLinkId,
  pageId: SpacePageId,
  blockId: SpaceBlockId,
  viewId: SpaceViewId,
  /** The T2 Connect tunnel hostname the link points at. */
  host: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type SpaceFormLink = typeof SpaceFormLink.Type;

export const SpaceFormLinkWithUrl = Schema.Struct({
  url: TrimmedNonEmptyString,
  link: SpaceFormLink,
});
export type SpaceFormLinkWithUrl = typeof SpaceFormLinkWithUrl.Type;

export const SpaceFormLinkCreateInput = SpaceFormLinkTarget;
export type SpaceFormLinkCreateInput = typeof SpaceFormLinkCreateInput.Type;
export const SpaceFormLinkCreateResult = SpaceFormLinkWithUrl;
export type SpaceFormLinkCreateResult = typeof SpaceFormLinkCreateResult.Type;

export const SpaceFormLinkGetInput = SpaceFormLinkTarget;
export type SpaceFormLinkGetInput = typeof SpaceFormLinkGetInput.Type;
/** The form's current link, or null once it was stopped. An expired link is still returned. */
export const SpaceFormLinkGetResult = Schema.Struct({
  link: Schema.NullOr(SpaceFormLinkWithUrl),
});
export type SpaceFormLinkGetResult = typeof SpaceFormLinkGetResult.Type;

export const SpaceFormLinkStopInput = SpaceFormLinkTarget;
export type SpaceFormLinkStopInput = typeof SpaceFormLinkStopInput.Type;
export const SpaceFormLinkStopResult = Schema.Struct({});
export type SpaceFormLinkStopResult = typeof SpaceFormLinkStopResult.Type;
