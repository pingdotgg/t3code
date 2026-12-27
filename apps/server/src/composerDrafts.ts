import {
  ComposerDraft,
  ComposerDraftError,
  type ComposerDraftsEvent,
  type ComposerDraftWriteInput,
  type ComposerDraftWriteResult,
} from "@t3tools/contracts/composerDraft";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

export class ComposerDraftService extends Context.Service<
  ComposerDraftService,
  {
    /** Every unsent draft, then the ones that change. */
    readonly subscribe: () => Stream.Stream<ComposerDraftsEvent, ComposerDraftError>;
    readonly write: (
      input: ComposerDraftWriteInput,
    ) => Effect.Effect<ComposerDraftWriteResult, ComposerDraftError>;
  }
>()("t3/composerDrafts/ComposerDraftService") {}

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(ComposerDraft));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Subscribers read what changed since their last read, so they need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const columns = sql`draft.thread_id AS "threadId", draft.text, draft.revision`;

  const readSince = Effect.fn("ComposerDraftService.readSince")(
    function* (revision: number, snapshot: boolean) {
      const rows = yield* sql`
        SELECT ${columns}
        FROM composer_drafts AS draft
        JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
        WHERE draft.revision > ${revision} AND thread.deleted_at IS NULL
          AND (${snapshot ? 0 : 1} OR draft.text <> '')
        ORDER BY draft.revision
      `.pipe(NodeSqliteClient.readOnly);
      return yield* decodeRows(rows);
    },
    Effect.mapError(
      (cause) => new ComposerDraftError({ message: "Could not read unsent drafts.", cause }),
    ),
  );

  const subscribe: ComposerDraftService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        let seen = 0;
        const read = (snapshot: boolean) =>
          Effect.suspend(() => readSince(seen, snapshot)).pipe(
            Effect.map((drafts): ComposerDraftsEvent => {
              seen = drafts.at(-1)?.revision ?? seen;
              return { snapshot, drafts };
            }),
          );
        return Stream.concat(
          Stream.fromEffect(read(true)),
          Stream.fromSubscription(subscription).pipe(
            Stream.mapEffect(() => read(false)),
            Stream.filter((event) => event.drafts.length > 0),
          ),
        );
      }),
    );

  const write: ComposerDraftService["Service"]["write"] = Effect.fn("ComposerDraftService.write")(
    function* ({ threadId, text, baseRevision }) {
      const save = Effect.gen(function* () {
        const rows = yield* sql`
          SELECT ${columns} FROM composer_drafts AS draft WHERE thread_id = ${threadId}
        `;
        const current = (yield* decodeRows(rows))[0] ?? { threadId, text: "", revision: 0 };
        if (current.revision !== baseRevision) return { applied: false, draft: current };
        // Replacing the row, rather than updating it, is what gives it a new revision.
        const saved = yield* sql`
          INSERT OR REPLACE INTO composer_drafts (thread_id, text)
          SELECT thread_id, ${text} FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND deleted_at IS NULL
          RETURNING thread_id AS "threadId", text, revision
        `;
        const [draft] = yield* decodeRows(saved);
        if (draft === undefined) {
          return yield* new ComposerDraftError({ message: "This thread no longer exists." });
        }
        return { applied: true, draft };
      });
      // Uninterruptible so a cancelled request cannot commit without telling subscribers.
      return yield* sql.withTransaction(save).pipe(
        Effect.catchIf(
          (error) => error._tag !== "ComposerDraftError",
          (cause) =>
            Effect.fail(new ComposerDraftError({ message: "Could not save the draft.", cause })),
        ),
        Effect.tap(({ applied }) => (applied ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.uninterruptible,
      );
    },
  );

  return ComposerDraftService.of({ subscribe, write });
});

export const layer = Layer.effect(ComposerDraftService, make);
