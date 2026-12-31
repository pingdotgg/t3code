import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ComposerDraft,
  ComposerDraftError,
  ComposerNewChat,
  type ComposerDraftsEvent,
  type ComposerDraftWriteInput,
  type ComposerDraftWriteResult,
} from "@t3tools/contracts/composerDraft";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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

const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      text: Schema.String,
      revision: Schema.Int,
      newChatJson: Schema.NullOr(Schema.String),
    }),
  ),
);
const NewChatJson = Schema.fromJsonString(ComposerNewChat);
const encodeNewChat = Schema.encodeEffect(NewChatJson);
const decodeNewChat = Schema.decodeUnknownOption(NewChatJson);
const decodeProject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ projectId: ComposerNewChat.fields.projectId })),
);
/** Settings saved by another version must not hide the text, nor let the agent do more. */
const readNewChat = (json: string): Option.Option<ComposerNewChat> =>
  Option.orElse(decodeNewChat(json), () =>
    Option.map(decodeProject(json), ({ projectId }) => ({
      projectId,
      runtimeMode: "approval-required" as const,
    })),
  );

const readDrafts = (rows: unknown) =>
  Effect.map(decodeRows(rows), (decoded) =>
    decoded.map(({ newChatJson, ...draft }): ComposerDraft => {
      if (newChatJson === null) return draft;
      const newChat = readNewChat(newChatJson);
      return Option.isSome(newChat) ? { ...draft, newChat: newChat.value } : draft;
    }),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A cleared row only tells open subscriptions about the clear, and none is open yet.
  yield* sql`DELETE FROM composer_drafts WHERE text = ''`.pipe(Effect.ignore({ log: true }));
  // Subscribers read what changed since their last read, so they need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const threads = sql`orchestration_v2_projection_threads`;
  // Once a new chat's thread exists, its draft is that thread's.
  const columns = sql`draft.thread_id AS "threadId", draft.text, draft.revision,
    CASE WHEN thread.thread_id IS NULL THEN draft.new_chat_json END AS "newChatJson"`;
  const drafts = sql`composer_drafts AS draft LEFT JOIN ${threads} AS thread USING (thread_id)`;

  const readSince = Effect.fn("ComposerDraftService.readSince")(
    function* (revision: number, snapshot: boolean) {
      const rows = yield* sql`
        SELECT ${columns}
        FROM ${drafts}
        WHERE draft.revision > ${revision} AND thread.deleted_at IS NULL
          AND (thread.thread_id IS NOT NULL OR draft.new_chat_json IS NOT NULL)
          AND (${snapshot ? 0 : 1} OR draft.text <> '')
        ORDER BY draft.revision
      `.pipe(NodeSqliteClient.readOnly);
      return yield* readDrafts(rows);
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
    function* ({ threadId, text, baseRevision, newChat }) {
      const save = Effect.gen(function* () {
        const rows = yield* sql`
          SELECT ${columns} FROM ${drafts} WHERE draft.thread_id = ${threadId}
        `;
        const current: ComposerDraft = (yield* readDrafts(rows))[0] ?? {
          threadId,
          text: "",
          revision: 0,
        };
        if (current.revision !== baseRevision) return { applied: false, draft: current };
        const [thread] = yield* sql<{ readonly deletedAt: string | null }>`
          SELECT deleted_at AS "deletedAt" FROM ${threads} WHERE thread_id = ${threadId}
        `;
        const chat = thread === undefined ? (newChat ?? current.newChat) : undefined;
        if (thread === undefined ? chat === undefined : thread.deletedAt !== null) {
          return yield* new ComposerDraftError({ message: "This thread no longer exists." });
        }
        const newChatJson = chat === undefined ? null : yield* encodeNewChat(chat);
        // Replacing the row, rather than updating it, is what gives it a new revision.
        const saved = yield* sql`
          INSERT OR REPLACE INTO composer_drafts (thread_id, text, new_chat_json)
          VALUES (${threadId}, ${text}, ${newChatJson})
          RETURNING thread_id AS "threadId", text, revision, new_chat_json AS "newChatJson"
        `;
        return { applied: true, draft: (yield* readDrafts(saved))[0]! };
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
