import * as C from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { BlockRow } from "../BlockStore.ts";
import { byteLength, historyLimits, limits } from "../CorePolicy.ts";
import * as Liveness from "../databases/Liveness.ts";
import { trashed } from "../databases/Types.ts";
import * as SpacesSql from "../SpacesSql.ts";
import { checkIds, getPageRow, isServiceError, strict, validateRaw } from "./Helpers.ts";
import type { Runtime } from "./Runtime.ts";

const decodeInput = Schema.decodeUnknownEffect(C.SpacePageRevisionDiffInput, strict);

const Row = Schema.Struct({
  block_id: Schema.String,
  page_id: Schema.String,
  parent_id: Schema.NullOr(Schema.String),
  rank: Schema.String,
  payload: Schema.String,
  logical_bytes: Schema.Int,
  deleted: Schema.Literals([0, 1]),
  merged_into: Schema.NullOr(Schema.String),
});
const Preimage = Schema.Struct({
  version: Schema.Literal(3),
  blocksBefore: Schema.Array(Schema.Struct({ id: Schema.String, row: Schema.NullOr(Row) })),
});
const decodePreimage = Schema.decodeUnknownOption(Schema.fromJsonString(Preimage));
const decodeStoredBlock = Schema.decodeUnknownOption(Schema.fromJsonString(C.SpaceBlock), strict);

const ID_CHUNK = 200;
const RESPONSE_ENVELOPE_BYTES = 1_024;

export type PageStates =
  | { readonly status: "ready"; readonly changes: readonly C.SpaceRevisionBlockChange[] }
  | { readonly status: "unavailable"; readonly reason: "expired" | "invalid_range" };

const unavailable = (reason: "expired" | "invalid_range"): PageStates => ({
  status: "unavailable",
  reason,
});

type Side = "none" | "here" | "elsewhere";
const sideOf = (row: BlockRow | null, pageId: string): Side =>
  row === null || row.deleted !== 0 ? "none" : row.page_id === pageId ? "here" : "elsewhere";

/**
 * The page's blocks at `from` and at `to`, compared. Revision rows are preimages: row r holds every
 * block it touched as it was at r - 1, so walking them newest first rebuilds earlier states from the
 * current rows. Every revision in (from, current] must still be retained.
 */
export const pageStatesBetween = Effect.fn("SpacesService.pageStatesBetween")(function* (input: {
  readonly pageId: C.SpacePageId;
  readonly from: number;
  readonly to: number;
  readonly nowMs: number;
  /** Restricts the comparison to these blocks; wave 4 uses it to reject one block of an agent run. */
  readonly only?: ReadonlySet<string>;
}) {
  const sql = yield* SpacesSql.SpacesSql;
  const page = yield* getPageRow(input.pageId);
  const current = page.revision;
  if (input.from >= input.to || input.to > current) return unavailable("invalid_range");
  if (current - input.from > historyLimits.maxRevisionsPerPage) return unavailable("expired");
  const rows = yield* sql<{
    readonly to_revision: number;
    readonly payload: string;
    readonly expires_at_ms: number;
  }>`SELECT to_revision, payload, expires_at_ms FROM spaces_revisions
    WHERE page_id = ${page.page_id} AND to_revision > ${input.from} AND to_revision <= ${current}
    ORDER BY to_revision DESC LIMIT ${historyLimits.maxRevisionsPerPage}`;
  if (
    rows.length !== current - input.from ||
    rows.some(
      (row, index) => row.to_revision !== current - index || row.expires_at_ms <= input.nowMs,
    )
  )
    return unavailable("expired");
  const preimages: {
    readonly revision: number;
    readonly blocks: typeof Preimage.Type.blocksBefore;
  }[] = [];
  for (const row of rows) {
    const decoded = decodePreimage(row.payload);
    if (Option.isNone(decoded)) return unavailable("expired");
    preimages.push({ revision: row.to_revision, blocks: decoded.value.blocksBefore });
  }
  const touched = new Set<string>();
  for (const preimage of preimages)
    for (const entry of preimage.blocks)
      if (input.only === undefined || input.only.has(entry.id)) touched.add(entry.id);
  const ids = [...touched];
  const after = new Map<string, BlockRow | null>(ids.map((id) => [id, null]));
  for (let at = 0; at < ids.length; at += ID_CHUNK) {
    const found =
      yield* sql<BlockRow>`SELECT * FROM spaces_blocks WHERE block_id IN ${sql.in(ids.slice(at, at + ID_CHUNK))}`;
    for (const row of found) after.set(row.block_id, row);
  }
  const overwrite = (state: Map<string, BlockRow | null>, preimage: (typeof preimages)[number]) => {
    for (const entry of preimage.blocks) if (touched.has(entry.id)) state.set(entry.id, entry.row);
  };
  for (const preimage of preimages) if (preimage.revision > input.to) overwrite(after, preimage);
  const before = new Map(after);
  for (const preimage of preimages) if (preimage.revision <= input.to) overwrite(before, preimage);
  const changes: C.SpaceRevisionBlockChange[] = [];
  for (const id of ids) {
    const was = before.get(id) ?? null;
    const now = after.get(id) ?? null;
    const sides = [sideOf(was, page.page_id), sideOf(now, page.page_id)] as const;
    if (!sides.includes("here")) continue;
    const moved = sides.includes("elsewhere");
    if (sides[0] === "here" && sides[1] === "here" && was!.payload === now!.payload) continue;
    const decode = (row: BlockRow | null, side: Side) => {
      if (side !== "here" || row === null) return null;
      const block = decodeStoredBlock(row.payload);
      return Option.isSome(block) ? block.value : undefined;
    };
    const beforeBlock = decode(was, sides[0]);
    const afterBlock = decode(now, sides[1]);
    if (beforeBlock === undefined || afterBlock === undefined) return unavailable("expired");
    changes.push({
      blockId: C.SpaceBlockId.make(id),
      change: moved
        ? "moved"
        : beforeBlock === null
          ? "added"
          : afterBlock === null
            ? "removed"
            : "changed",
      before: beforeBlock,
      after: afterBlock,
    });
  }
  changes.sort((a, b) => {
    const left = (a.after ?? a.before)?.order ?? "";
    const right = (b.after ?? b.before)?.order ?? "";
    return left < right ? -1 : left > right ? 1 : a.blockId < b.blockId ? -1 : 1;
  });
  return { status: "ready", changes } satisfies PageStates;
});

export const make = (rt: Runtime) => {
  const { admit, checkEnvironment, read } = rt;
  const diffPageRevisions = Effect.fn("SpacesService.diffPageRevisions")(function* (raw: unknown) {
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
        yield* checkIds(input);
        const page = yield* getPageRow(input.pageId);
        if (page.root_order === null && (yield* Liveness.insideDeadDatabase(page.page_id)))
          return yield* trashed();
        const toRevision = input.toRevision ?? page.revision;
        const states = yield* pageStatesBetween({
          pageId: page.page_id,
          from: input.fromRevision,
          to: toRevision,
          nowMs: meta.observed_time_ms,
        });
        if (states.status === "unavailable") {
          const result: C.SpacePageRevisionDiffResult = {
            status: "unavailable",
            pageId: page.page_id,
            reason: states.reason,
          };
          return result;
        }
        const changes: C.SpaceRevisionBlockChange[] = [];
        let bytes = RESPONSE_ENVELOPE_BYTES;
        for (const change of states.changes) {
          const size = byteLength(change) + 1;
          if (
            changes.length >= C.SPACE_REVISION_DIFF_MAX_CHANGES ||
            bytes + size > limits.maxBlockWindowResponseBytes
          )
            break;
          bytes += size;
          changes.push(change);
        }
        const result: C.SpacePageRevisionDiffResult = {
          status: "ready",
          pageId: page.page_id,
          fromRevision: input.fromRevision,
          toRevision,
          total: states.changes.length,
          changes,
          truncated: changes.length < states.changes.length,
        };
        return result;
      }),
    );
  });
  return { diffPageRevisions };
};
