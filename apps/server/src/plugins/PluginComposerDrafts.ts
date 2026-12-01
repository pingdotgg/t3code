import {
  PluginDraftError,
  type PluginDraftSave,
  type PluginDraftSnapshot,
  type PluginDraftTarget,
  type ServerAuthSessionMethod,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Hex from "effect/encoding/Hex";

const empty = { revision: 0, text: "" } satisfies PluginDraftSnapshot;
const storageError = () => new PluginDraftError({ reason: "storage" });

export const makeDraftSync = Effect.fn("PluginComposerDrafts.make")(function* (
  enabled: Effect.Effect<boolean>,
  lifecycle: Stream.Stream<unknown>,
  lock: Semaphore.Semaphore,
) {
  const digest = yield* Digest.Digest;
  const signals = yield* RcMap.make({
    lookup: (_: string) => PubSub.sliding<void>(1),
  });

  const authorize = Effect.fn("PluginComposerDrafts.authorize")(function* (
    method: ServerAuthSessionMethod,
  ) {
    if (method === "bearer-access-token" || !(yield* enabled)) {
      return yield* new PluginDraftError({ reason: "unavailable" });
    }
  });

  const ownerOf = (key: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(key))
      .pipe(Effect.map(Hex.encode), Effect.mapError(storageError));
  const signalKey = (owner: string, target: PluginDraftTarget) =>
    `${owner}:${target.projectId.length}:${target.projectId}:${target.threadId}`;

  const checkThread = Effect.fn("PluginComposerDrafts.checkThread")(function* (
    target: PluginDraftTarget,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = ${target.threadId} AND project_id = ${target.projectId} AND deleted_at IS NULL
    `.pipe(Effect.mapError(storageError));
    if (rows.length === 0) return yield* new PluginDraftError({ reason: "thread" });
  });

  const read = Effect.fn("PluginComposerDrafts.read")(function* (
    owner: string,
    target: PluginDraftTarget,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<PluginDraftSnapshot>`
      SELECT revision, text FROM plugin_composer_drafts
      WHERE owner = ${owner} AND project_id = ${target.projectId} AND thread_id = ${target.threadId}
    `.pipe(Effect.mapError(storageError));
    return rows[0] ?? empty;
  });

  const save = Effect.fn("PluginComposerDrafts.save")(
    function* (input: PluginDraftSave, method: ServerAuthSessionMethod) {
      yield* authorize(method);
      const owner = yield* ownerOf(input.key);
      const sql = yield* SqlClient.SqlClient;
      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* checkThread(input);
            const persisted = yield* read(owner, input);
            if (input.revision !== persisted.revision || persisted.text === input.text)
              return persisted;
            if (persisted.revision === 0) {
              const rows = yield* sql<{
                count: number;
              }>`SELECT COUNT(*) AS count FROM plugin_composer_drafts`;
              if ((rows[0]?.count ?? 0) >= 2048)
                return yield* new PluginDraftError({ reason: "limit" });
            }
            const next = { revision: persisted.revision + 1, text: input.text };
            yield* sql`
          INSERT INTO plugin_composer_drafts (owner, project_id, thread_id, revision, text)
          VALUES (${owner}, ${input.projectId}, ${input.threadId}, ${next.revision}, ${next.text})
          ON CONFLICT (owner, project_id, thread_id)
          DO UPDATE SET revision = excluded.revision, text = excluded.text
        `;
            return next;
          }),
        )
        .pipe(Effect.catchTags({ SqlError: () => Effect.fail(storageError()) }));
      if (result.revision > input.revision && result.text === input.text) {
        const signal = yield* RcMap.getOption(signals, signalKey(owner, input));
        if (Option.isSome(signal)) yield* PubSub.publish(signal.value, undefined);
      }
      return result;
    },
    Effect.scoped,
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  const subscribe = (target: PluginDraftTarget, method: ServerAuthSessionMethod) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* authorize(method);
        const owner = yield* ownerOf(target.key);
        const updates = yield* RcMap.get(signals, signalKey(owner, target));
        const subscription = yield* PubSub.subscribe(updates);
        const readCurrent = Effect.gen(function* () {
          yield* authorize(method);
          yield* checkThread(target);
          return yield* read(owner, target);
        }).pipe(lock.withPermits(1));
        return Stream.concat(
          Stream.succeed(undefined),
          Stream.merge(Stream.fromSubscription(subscription), lifecycle),
        ).pipe(
          Stream.mapEffect(() => readCurrent),
          Stream.changesWith((a, b) => a.revision === b.revision),
        );
      }),
    );

  return { save, subscribe };
});
