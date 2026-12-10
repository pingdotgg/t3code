import type { SpaceFormLink, SpaceFormLinkId, SpaceFormLinkTarget } from "@t2code/contracts";
import { SpaceFormLinkId as FormLinkId } from "@t2code/contracts";
import * as C from "@t2code/contracts/spaces";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { notFound } from "./databases/Types.ts";
import { resolveView } from "./sharedDatabases/Scope.ts";
import * as SpacesSql from "./SpacesSql.ts";

interface LinkRow {
  readonly link_id: string;
  readonly page_id: C.SpacePageId;
  readonly block_id: C.SpaceBlockId;
  readonly view_id: C.SpaceViewId;
  readonly host: string;
  readonly created_at: string;
  readonly expires_at: string;
}

const linkFromRow = (row: LinkRow): SpaceFormLink => ({
  id: FormLinkId.make(row.link_id),
  pageId: row.page_id,
  blockId: row.block_id,
  viewId: row.view_id,
  host: row.host,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

export const find = Effect.fn("SpacesFormLinks.find")(function* (target: SpaceFormLinkTarget) {
  const sql = yield* SpacesSql.SpacesSql;
  const [row] = yield* sql<LinkRow>`SELECT * FROM spaces_form_links
    WHERE block_id = ${target.blockId} AND view_id = ${target.viewId}`;
  return row ? linkFromRow(row) : null;
});

/** The stored link behind a credential. Whether its form is still live is decided per request by the form read. */
export const findById = Effect.fn("SpacesFormLinks.findById")(function* (linkId: SpaceFormLinkId) {
  const sql = yield* SpacesSql.SpacesSql;
  const [row] = yield* sql<LinkRow>`SELECT * FROM spaces_form_links WHERE link_id = ${linkId}`;
  return row ? linkFromRow(row) : null;
});

/** One link per form view: the new row ends the old link. The target must be a live form view of the page. */
export const replace = Effect.fn("SpacesFormLinks.replace")(function* (link: SpaceFormLink) {
  const sql = yield* SpacesSql.SpacesSql;
  const scope = yield* resolveView(link.pageId, link.pageId, link.blockId, link.viewId);
  if (scope.shape.type !== "form") return yield* notFound("view", link.viewId);
  yield* sql`INSERT INTO spaces_form_links
      (link_id, page_id, block_id, view_id, host, created_at, expires_at)
    VALUES (${link.id}, ${link.pageId}, ${link.blockId}, ${link.viewId}, ${link.host},
      ${link.createdAt}, ${link.expiresAt})
    ON CONFLICT(block_id, view_id) DO UPDATE SET link_id = excluded.link_id,
      page_id = excluded.page_id, host = excluded.host, created_at = excluded.created_at,
      expires_at = excluded.expires_at`;
});

export const remove = Effect.fn("SpacesFormLinks.remove")(function* (target: SpaceFormLinkTarget) {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`DELETE FROM spaces_form_links
    WHERE block_id = ${target.blockId} AND view_id = ${target.viewId}`;
});

export const purgeExpired = Effect.fn("SpacesFormLinks.purgeExpired")(function* (now: number) {
  const sql = yield* SpacesSql.SpacesSql;
  yield* sql`DELETE FROM spaces_form_links WHERE expires_at <= ${DateTime.formatIso(DateTime.makeUnsafe(now))}`;
});
