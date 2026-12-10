import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Liveness from "../databases/Liveness.ts";
import * as PageStore from "../PageStore.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { checkIds, getPageRow, isServiceError, strict, validateRaw } from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeInput = Schema.decodeUnknownEffect(C.SpacePageBacklinksInput, strict);

interface BacklinkRow {
  readonly page_id: C.SpacePageId;
  readonly mentions: number;
  readonly root_order: string | null;
}

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read } = rt;
  const listPageBacklinks = Effect.fn("SpacesService.listPageBacklinks")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeInput),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* read(environmentId, () =>
      Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* checkIds(input);
        const target = yield* getPageRow(input.pageId);
        const rows = yield* sql<BacklinkRow>`
          SELECT b.page_id AS page_id, COUNT(*) AS mentions, p.root_order AS root_order
          FROM spaces_page_links l
          JOIN spaces_blocks b ON b.block_id = l.source_block_id AND b.deleted = 0
          JOIN spaces_pages p ON p.page_id = b.page_id AND p.trash_batch_id IS NULL
          WHERE l.target_page_id = ${target.page_id} AND b.page_id <> ${target.page_id}
          GROUP BY b.page_id
          ORDER BY p.updated_at DESC, b.page_id
          LIMIT ${C.SPACE_BACKLINKS_COUNT_MAX + 1}`;
        const items: C.SpacePageBacklink[] = [];
        for (const row of rows.slice(0, C.SPACE_BACKLINKS_LISTED)) {
          if (row.root_order === null && !(yield* Liveness.pageLive(row.page_id))) continue;
          const page = yield* PageStore.load(row.page_id).pipe(
            Effect.flatMap((pageRow) =>
              Effect.try({ try: () => PageStore.summary(pageRow), catch: () => null }),
            ),
            Effect.option,
          );
          if (Option.isSome(page)) items.push({ page: page.value, mentions: row.mentions });
        }
        const result: C.SpacePageBacklinksResult = {
          pageId: target.page_id,
          total: Math.min(rows.length, C.SPACE_BACKLINKS_COUNT_MAX),
          items,
        };
        return result;
      }),
    );
  });
  return { listPageBacklinks };
};
