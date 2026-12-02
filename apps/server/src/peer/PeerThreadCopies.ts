import {
  EnvironmentId,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  type PeerLinkName,
  type PeerLinkThreadInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** A copy nobody saved again for this long is dropped, so copies of finished work do not pile up. */
const KEPT_FOR = Duration.days(30);

const SnapshotJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const PageJson = Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeSnapshot = Schema.encodeEffect(SnapshotJson);
const decodeSnapshot = Schema.decodeUnknownEffect(SnapshotJson);
const encodePage = Schema.encodeEffect(PageJson);
const decodePage = Schema.decodeUnknownEffect(PageJson);

export type SavedSnapshot = Extract<OrchestrationV2ThreadStreamItem, { kind: "snapshot" }>;

/**
 * The copies this environment keeps of linked environments' threads: a thread's snapshot and the
 * history pages behind it, as the linked environment served them. A copy does not depend on its
 * link, so it is read after the link expired or was removed. Storage failures are logged and read
 * as no copy: a copy is a fallback, never the reason a read or a run fails.
 */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>, fallback: A) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("A saved copy of a linked thread could not be read or written", {
          cause,
        }).pipe(Effect.as(fallback)),
      ),
    );

  const save = Effect.fn("PeerThreadCopies.save")(function* (
    input: PeerLinkThreadInput,
    copy: {
      readonly label: string;
      readonly snapshot: SavedSnapshot;
      readonly pages: ReadonlyArray<{
        readonly cursor: string;
        readonly page: OrchestrationV2ThreadHistoryPage;
      }>;
    },
  ) {
    const now = yield* DateTime.now;
    const snapshot = yield* encodeSnapshot(copy.snapshot);
    const pages = yield* Effect.forEach(copy.pages, ({ cursor, page }) =>
      encodePage(page).pipe(Effect.map((json) => ({ cursor, json }))),
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM peer_thread_copy_pages
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        `;
        yield* sql`
          INSERT INTO peer_thread_copies (environment_id, thread_id, label, saved_at, snapshot_json)
          VALUES (
            ${input.environmentId}, ${input.threadId}, ${copy.label},
            ${DateTime.formatIso(now)}, ${snapshot}
          )
          ON CONFLICT (environment_id, thread_id) DO UPDATE SET
            label = excluded.label,
            saved_at = excluded.saved_at,
            snapshot_json = excluded.snapshot_json
        `;
        yield* Effect.forEach(
          pages,
          ({ cursor, json }) => sql`
            INSERT INTO peer_thread_copy_pages (environment_id, thread_id, cursor, page_json)
            VALUES (${input.environmentId}, ${input.threadId}, ${cursor}, ${json})
            ON CONFLICT (environment_id, thread_id, cursor) DO UPDATE SET
              page_json = excluded.page_json
          `,
          { discard: true },
        );
        const expired = DateTime.formatIso(DateTime.subtractDuration(now, KEPT_FOR));
        yield* sql`
          DELETE FROM peer_thread_copy_pages
          WHERE (environment_id, thread_id) IN (
            SELECT environment_id, thread_id FROM peer_thread_copies WHERE saved_at < ${expired}
          )
        `;
        yield* sql`DELETE FROM peer_thread_copies WHERE saved_at < ${expired}`;
      }),
    );
  });

  const snapshot = Effect.fn("PeerThreadCopies.snapshot")(function* (input: PeerLinkThreadInput) {
    const rows = yield* sql<{ snapshot_json: string }>`
      SELECT snapshot_json FROM peer_thread_copies
      WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
    `.pipe(NodeSqliteClient.readOnly);
    const row = rows[0];
    if (row === undefined) return Option.none<SavedSnapshot>();
    const item = yield* decodeSnapshot(row.snapshot_json);
    return item.kind === "snapshot" ? Option.some(item) : Option.none<SavedSnapshot>();
  });

  const page = Effect.fn("PeerThreadCopies.page")(function* (
    input: PeerLinkThreadInput,
    cursor: string,
  ) {
    const rows = yield* sql<{ page_json: string }>`
      SELECT page_json FROM peer_thread_copy_pages
      WHERE environment_id = ${input.environmentId}
        AND thread_id = ${input.threadId}
        AND cursor = ${cursor}
    `.pipe(NodeSqliteClient.readOnly);
    const row = rows[0];
    return row === undefined ? Option.none() : Option.some(yield* decodePage(row.page_json));
  });

  const remove = Effect.fn("PeerThreadCopies.remove")(function* (input: PeerLinkThreadInput) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM peer_thread_copy_pages
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        `;
        yield* sql`
          DELETE FROM peer_thread_copies
          WHERE environment_id = ${input.environmentId} AND thread_id = ${input.threadId}
        `;
      }),
    );
  });

  /** Each environment a copy is held of, under the name its newest copy was saved with. */
  const environments = sql<{ environment_id: string; label: string }>`
    SELECT environment_id, label FROM peer_thread_copies AS copy
    WHERE saved_at = (
      SELECT MAX(saved_at) FROM peer_thread_copies WHERE environment_id = copy.environment_id
    )
    GROUP BY environment_id
    ORDER BY label, environment_id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) =>
      rows.map((row): PeerLinkName => ({
        environmentId: EnvironmentId.make(row.environment_id),
        label: row.label,
      })),
    ),
  );

  return {
    save: (...args: Parameters<typeof save>) => quiet(save(...args), undefined),
    snapshot: (input: PeerLinkThreadInput) => quiet(snapshot(input), Option.none<SavedSnapshot>()),
    page: (input: PeerLinkThreadInput, cursor: string) =>
      quiet(page(input, cursor), Option.none<OrchestrationV2ThreadHistoryPage>()),
    remove: (input: PeerLinkThreadInput) => quiet(remove(input), undefined),
    environments: quiet(environments, [] as ReadonlyArray<PeerLinkName>),
  };
});
