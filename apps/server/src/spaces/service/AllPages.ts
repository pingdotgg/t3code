import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { byteLength, ensureLimit, limits } from "../CorePolicy.ts";
import * as Liveness from "../databases/Liveness.ts";
import * as SpacesSql from "../SpacesSql.ts";
import {
  type PageRow,
  pageSummary,
  isServiceError,
  strict,
  validateRaw,
  cursorFor,
  cursorFrom,
  checkIds,
  getSpace,
} from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeAllPages = Schema.decodeUnknownEffect(C.SpaceAllPagesInput, strict);
const defaultSort: C.SpaceAllPagesSort = { by: "edited", direction: "desc" };

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read } = rt;
  const listAllPages = Effect.fn("SpacesService.listAllPages")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeAllPages),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
    const { by, direction } = input.sort ?? defaultSort;
    const operation = `listAllPages:${by}:${direction}`;
    return yield* read(environmentId, (meta) =>
      Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* checkIds(input);
        if (input.spaceId !== undefined) yield* getSpace(input.spaceId);
        const limit = input.limit ?? limits.maxListRows;
        yield* ensureLimit("maxListRows", limit);
        const filter = input.spaceId ?? "";
        const cursor = yield* cursorFrom(
          input.cursor,
          environmentId,
          operation,
          filter,
          meta.catalog_revision,
        );
        // The key and the page id share one direction so a single index serves both sorts and cursors.
        const key =
          by === "title"
            ? sql`p.title COLLATE NOCASE`
            : by === "created"
              ? sql`p.created_at`
              : sql`p.updated_at`;
        const ascending = direction === "asc";
        const after = cursor
          ? sql`AND (${key}, p.page_id) ${ascending ? sql`>` : sql`<`} (${cursor.key}${
              by === "title" ? sql` COLLATE NOCASE` : sql``
            }, ${cursor.id})`
          : sql``;
        const scope = input.spaceId === undefined ? sql`` : sql`AND p.space_id = ${input.spaceId}`;
        const order = ascending
          ? sql`ORDER BY ${key} ASC, p.page_id ASC`
          : sql`ORDER BY ${key} DESC, p.page_id DESC`;
        const rows = yield* sql<
          PageRow & {
            readonly space_title: string;
            readonly has_children: number;
            readonly parent_title: string | null;
          }
        >`SELECT p.*, s.title AS space_title, EXISTS(SELECT 1 FROM spaces_pins pin WHERE pin.page_id=p.page_id) AS is_pinned,
        EXISTS(SELECT 1 FROM spaces_blocks cb JOIN spaces_page_owners co ON co.owner_block_id=cb.block_id
          JOIN spaces_pages cp ON cp.page_id=co.child_page_id WHERE cb.page_id=p.page_id
          AND cb.deleted=0 AND json_extract(cb.payload,'$.type')='child_page'
          AND cp.trash_batch_id IS NULL AND cp.space_id=p.space_id AND cp.root_order IS NULL) AS has_children,
        o.owner_block_id, b.page_id AS parent_page_id, b.deleted AS owner_deleted,
        parent.space_id AS parent_space_id, parent.title AS parent_title, json_extract(b.payload,'$.type') AS owner_type
        FROM spaces_pages p JOIN spaces s ON s.space_id = p.space_id
        LEFT JOIN spaces_page_owners o ON o.child_page_id = p.page_id
        LEFT JOIN spaces_blocks b ON b.block_id = o.owner_block_id
        LEFT JOIN spaces_pages parent ON parent.page_id = b.page_id
        WHERE p.trash_batch_id IS NULL AND p.data_source_id IS NULL ${scope} ${after}
        ${order} LIMIT ${limit + 1}`;
        // Pages inside a dead database are not reachable, so they drop out of the window.
        const dead = new Set<string>();
        for (const row of rows)
          if (row.root_order === null && !(yield* Liveness.pageLive(row.page_id)))
            dead.add(row.page_id);
        const cursorKey = (row: PageRow) =>
          by === "title" ? row.title : by === "created" ? row.created_at : row.updated_at;
        let take = Math.min(limit, rows.length);
        while (true) {
          const last = rows[take - 1];
          const result: C.SpaceAllPagesResult = {
            items: rows
              .slice(0, take)
              .filter((row) => !dead.has(row.page_id))
              .map((row) => {
                const page = { ...pageSummary(row), hasChildren: row.has_children === 1 };
                return {
                  page,
                  spaceTitle: row.space_title,
                  ...(page.location?.kind === "child" && row.parent_title !== null
                    ? { parentTitle: row.parent_title }
                    : {}),
                };
              }),
            catalogRevision: meta.catalog_revision,
            nextCursor:
              take < rows.length && last
                ? yield* cursorFor(
                    environmentId,
                    operation,
                    filter,
                    meta.catalog_revision,
                    cursorKey(last),
                    last.page_id,
                  )
                : null,
          };
          const size = byteLength(result);
          if (size <= limits.maxListResponseBytes) return result;
          if (take <= 1) yield* ensureLimit("maxListResponseBytes", size);
          take--;
        }
      }),
    );
  });
  return { listAllPages };
};
