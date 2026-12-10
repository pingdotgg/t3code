import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { byteLength, ensureLimit, limits } from "../CorePolicy.ts";
import * as Liveness from "../databases/Liveness.ts";
import * as PageChanges from "../PageChanges.ts";
import * as PageStore from "../PageStore.ts";
import * as SpacesSql from "../SpacesSql.ts";
import {
  type PageRow,
  pageSummary,
  strict,
  isServiceError,
  validateRaw,
  cursorFor,
  cursorFrom,
  checkIds,
  getPageRow,
  getSpace,
} from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeSet = Schema.decodeUnknownEffect(C.SpaceTemplateSetInput, strict);
const decodeList = Schema.decodeUnknownEffect(C.SpaceTemplateListInput, strict);

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, run, read } = rt;
  const setPageTemplate = Effect.fn("SpacesService.setPageTemplate")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeSet),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* run(environmentId, (meta) =>
      Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* checkIds(input);
        const page = yield* getPageRow(input.pageId);
        yield* PageStore.assertActive(page);
        if (page.data_source_id !== null)
          return yield* new C.SpaceValidationError({ reason: "invalid_input" });
        if (page.root_order === null) yield* Liveness.assertPageLive(page.page_id);
        if ((page.template_at_ms != null) === input.template) return {};
        yield* sql`UPDATE spaces_pages SET template_at_ms = ${input.template ? meta.observed_time_ms : null} WHERE page_id = ${page.page_id}`;
        yield* sql`UPDATE spaces_library_sequence SET sequence = sequence + 1 WHERE singleton = 1`;
        yield* PageChanges.recordPage(page.page_id, page.space_id, { tree: true });
        return {};
      }),
    );
  });
  const listTemplates = Effect.fn("SpacesService.listTemplates")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeList),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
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
          "listTemplates",
          filter,
          meta.catalog_revision,
        );
        const marked = cursor ? Number(cursor.key) : 0;
        if (cursor && (!Number.isSafeInteger(marked) || String(marked) !== cursor.key))
          return yield* new C.SpaceValidationError({ reason: "invalid_cursor" });
        const after = cursor
          ? sql`AND (p.template_at_ms < ${marked} OR (p.template_at_ms = ${marked} AND p.page_id < ${cursor.id}))`
          : sql``;
        const scope = input.spaceId === undefined ? sql`` : sql`AND p.space_id = ${input.spaceId}`;
        const rows = yield* sql<PageRow & { readonly space_title: string }>`
          SELECT p.*, s.title AS space_title, EXISTS(SELECT 1 FROM spaces_pins pin WHERE pin.page_id = p.page_id) AS is_pinned,
          o.owner_block_id, b.page_id AS parent_page_id, b.deleted AS owner_deleted,
          parent.space_id AS parent_space_id, json_extract(b.payload, '$.type') AS owner_type
          FROM spaces_pages p JOIN spaces s ON s.space_id = p.space_id
          LEFT JOIN spaces_page_owners o ON o.child_page_id = p.page_id
          LEFT JOIN spaces_blocks b ON b.block_id = o.owner_block_id
          LEFT JOIN spaces_pages parent ON parent.page_id = b.page_id
          WHERE p.template_at_ms IS NOT NULL AND p.trash_batch_id IS NULL AND p.data_source_id IS NULL ${scope} ${after}
          ORDER BY p.template_at_ms DESC, p.page_id DESC LIMIT ${limit + 1}`;
        // Pages inside a dead database are not reachable, so they drop out of the window.
        const dead = new Set<string>();
        for (const row of rows)
          if (row.root_order === null && !(yield* Liveness.pageLive(row.page_id)))
            dead.add(row.page_id);
        let take = Math.min(limit, rows.length);
        while (true) {
          const last = rows[take - 1];
          const result: C.SpaceAllPagesResult = {
            items: rows
              .slice(0, take)
              .filter((row) => !dead.has(row.page_id))
              .map((row) => ({ page: pageSummary(row), spaceTitle: row.space_title })),
            catalogRevision: meta.catalog_revision,
            nextCursor:
              take < rows.length && last
                ? yield* cursorFor(
                    environmentId,
                    "listTemplates",
                    filter,
                    meta.catalog_revision,
                    String(last.template_at_ms),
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
  return { setPageTemplate, listTemplates };
};
