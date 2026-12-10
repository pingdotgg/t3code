import * as C from "@t2code/contracts/spaces";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { parseActor } from "../Actor.ts";
import { historyLimits } from "../CorePolicy.ts";
import * as Liveness from "../databases/Liveness.ts";
import { trashed } from "../databases/Types.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { checkIds, getPageRow, isServiceError, strict, validateRaw } from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeInput = Schema.decodeUnknownEffect(C.SpacePageRevisionsInput, strict);
const decodeIds = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(C.SpaceBlockId)));

interface RevisionActorRow {
  readonly to_revision: number;
  readonly created_at_ms: number;
  readonly actor: string | null;
  readonly block_ids: string | null;
  readonly block_count: number;
}

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read } = rt;
  const listPageRevisions = Effect.fn("SpacesService.listPageRevisions")(function* (raw: unknown) {
    const environmentId = yield* admit();
    const input = yield* validateRaw(raw).pipe(
      Effect.flatMap(decodeInput),
      Effect.mapError((e) =>
        isServiceError(e) ? e : new C.SpaceValidationError({ reason: "invalid_input" }),
      ),
    );
    yield* checkEnvironment(environmentId, input.environmentId);
    return yield* read(environmentId, (meta) =>
      Effect.gen(function* () {
        const sql = yield* SpacesSql.SpacesSql;
        yield* checkIds(input);
        const page = yield* getPageRow(input.pageId);
        if (page.root_order === null && (yield* Liveness.insideDeadDatabase(page.page_id)))
          return yield* trashed();
        const rows = yield* sql<RevisionActorRow>`
          SELECT to_revision, created_at_ms, actor, block_ids, block_count FROM spaces_revisions
          WHERE page_id = ${page.page_id} AND expires_at_ms > ${meta.observed_time_ms} ORDER BY to_revision DESC LIMIT ${historyLimits.maxRevisionsPerPage}`;
        const result: C.SpacePageRevisionsResult = {
          pageId: page.page_id,
          revision: page.revision,
          entries: rows.map((row) => {
            const ids = row.block_ids === null ? null : decodeIds(row.block_ids);
            return {
              revision: row.to_revision,
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(row.created_at_ms)),
              actor: parseActor(row.actor),
              blockIds: ids?._tag === "Some" ? ids.value : [],
              blockCount: row.block_count,
            };
          }),
        };
        return result;
      }),
    );
  });
  return { listPageRevisions };
};
