import {
  PluginCollectionDocument,
  PluginCollectionError,
  PluginInboxEntry,
  PluginQaEvidence,
  type ThreadId,
  type PluginCollection,
  type PluginCollectionMutation,
  type PluginCollectionTarget,
} from "@t3tools/contracts";
import { commandRunsTests, countFailedTests } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const limit = 100;
const decodeDocuments = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      ...PluginCollectionDocument.fields,
      values: Schema.fromJsonString(PluginCollectionDocument.fields.values),
    }),
  ),
);

export const addressOf = (
  target: PluginCollectionTarget,
  collection: PluginCollection,
  sessionId: string,
) => {
  const scope = target.scope;
  const scopeId =
    scope.kind === "project" ? scope.projectId : scope.kind === "thread" ? scope.threadId : "";
  const owner = collection.visibility === "session" ? sessionId : "";
  return [target.pluginId, target.collectionId, scope.kind, scopeId, owner] as const;
};

type Address = ReturnType<typeof addressOf>;
const isCollectionError = Schema.is(PluginCollectionError);
const encodeValues = Schema.encodeEffect(
  Schema.fromJsonString(PluginCollectionDocument.fields.values),
);
const decodeQa = Schema.decodeUnknownEffect(Schema.Array(PluginQaEvidence));
const decodeInbox = Schema.decodeUnknownEffect(Schema.Array(PluginInboxEntry));
const unavailableStorage = () => new PluginCollectionError({ reason: "storage" });

export const checkScope = Effect.fn("PluginDocuments.checkScope")(function* (
  scope: PluginCollectionTarget["scope"],
) {
  if (scope.kind === "environment") return;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* (
    scope.kind === "project"
      ? sql`SELECT 1 FROM projection_projects WHERE project_id = ${scope.projectId} AND deleted_at IS NULL`
      : sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${scope.threadId} AND deleted_at IS NULL`
  ).pipe(Effect.mapError(unavailableStorage));
  if (rows.length === 0) return yield* new PluginCollectionError({ reason: "scope" });
});

export const list = Effect.fn("PluginDocuments.list")(function* (
  [plugin, collection, kind, scope, owner]: Address,
  authorId: string,
  onlyCreatorEdits: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    id: string;
    revision: number;
    values: string;
    updatedAt: string;
    author: string | null;
    isCreator: number;
  }>`
    SELECT document_id AS id, revision, values_json AS "values", updated_at AS updatedAt,
      author_label AS author, author_id = ${authorId} AS isCreator
    FROM plugin_documents
    WHERE plugin_id = ${plugin} AND collection_id = ${collection} AND scope_kind = ${kind}
      AND scope_id = ${scope} AND owner = ${owner}
    ORDER BY updated_at DESC, document_id
    LIMIT ${limit}
  `.pipe(Effect.mapError(unavailableStorage));
  const documents = yield* decodeDocuments(
    rows.map(({ author, isCreator, ...row }) => ({
      ...row,
      ...(author === null ? {} : { author }),
      ...(onlyCreatorEdits ? { editable: isCreator === 1 } : {}),
    })),
  ).pipe(Effect.mapError(unavailableStorage));
  return { documents };
});

function validValues(collection: PluginCollection, values: PluginCollectionDocument["values"]) {
  if (Object.keys(values).some((key) => !collection.fields.some(({ id }) => id === key)))
    return false;
  if (Object.values(values).reduce((sum, value) => sum + value.length, 0) > 4096) return false;
  return collection.fields.every((field) => {
    const value = values[field.id]?.trim();
    if (!value) return !field.required;
    switch (field.kind) {
      case "date": {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = DateTime.make(value);
        return Option.isSome(parsed) && DateTime.formatIsoDateUtc(parsed.value) === value;
      }
      case "url": {
        try {
          const url = new URL(value);
          return url.protocol === "https:" || url.protocol === "http:";
        } catch {
          return false;
        }
      }
      case "select":
        return field.options.includes(value) && value === values[field.id];
      default:
        return true;
    }
  });
}

export const mutate = Effect.fn("PluginDocuments.mutate")(function* (
  address: Address,
  definition: PluginCollection,
  input: PluginCollectionMutation,
  actor: { readonly id: string; readonly label?: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const [plugin, collection, kind, scope, owner] = address;
  const command = input.command;
  if (command.kind === "inbox-status" || definition.source === "project-results") {
    if (
      definition.source === "project-results" &&
      command.kind === "inbox-status" &&
      input.scope.kind === "project"
    ) {
      yield* checkScope(input.scope);
      return yield* setInboxStatus(address, command);
    }
    return yield* new PluginCollectionError({ reason: "invalid-values" });
  }
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* checkScope(input.scope);
        const match = sql`plugin_id = ${plugin} AND collection_id = ${collection}
      AND scope_kind = ${kind} AND scope_id = ${scope} AND owner = ${owner}`;
        const where = sql`${match} AND document_id = ${command.id}`;
        const mayEdit =
          definition.editPolicy === "creator" ? sql`AND author_id = ${actor.id}` : sql``;
        if (command.kind === "delete") {
          const deleted = yield* sql`DELETE FROM plugin_documents WHERE ${where}
        AND revision = ${command.revision} ${mayEdit} RETURNING document_id`;
          if (deleted.length === 0) return yield* new PluginCollectionError({ reason: "conflict" });
          return;
        }
        if (!validValues(definition, command.values)) {
          return yield* new PluginCollectionError({ reason: "invalid-values" });
        }

        for (const field of definition.fields) {
          const threadId = command.values[field.id];
          if (field.kind !== "thread" || !threadId) continue;
          const visible = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND deleted_at IS NULL
            ${input.scope.kind === "project" ? sql`AND project_id = ${input.scope.projectId}` : sql``}
        `;
          if (visible.length === 0)
            return yield* new PluginCollectionError({ reason: "invalid-values" });
        }
        const values = yield* encodeValues(command.values).pipe(
          Effect.mapError(unavailableStorage),
        );
        const now = yield* DateTime.now;
        const updatedAt = DateTime.formatIso(now);
        if (command.revision === null) {
          const existing = yield* sql<{ revision: number; values: string; authorId: string }>`
        SELECT revision, values_json AS "values", author_id AS authorId FROM plugin_documents WHERE ${where}
      `;
          if (existing[0]) {
            if (
              existing[0].revision === 1 &&
              existing[0].values === values &&
              existing[0].authorId === actor.id
            )
              return;
            return yield* new PluginCollectionError({ reason: "conflict" });
          }
          const [{ count } = { count: 0 }] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM plugin_documents WHERE ${match}
      `;
          if (count >= limit) return yield* new PluginCollectionError({ reason: "limit" });
          yield* sql`INSERT INTO plugin_documents
        (plugin_id, collection_id, scope_kind, scope_id, owner, document_id, revision, author_id, author_label, values_json, updated_at)
        VALUES (${plugin}, ${collection}, ${kind}, ${scope}, ${owner}, ${command.id}, 1, ${actor.id}, ${actor.label ?? null}, ${values}, ${updatedAt})`;
          return;
        }
        const updated = yield* sql`UPDATE plugin_documents
      SET values_json = ${values}, updated_at = ${updatedAt}, revision = revision + 1
      WHERE ${where} AND revision = ${command.revision} ${mayEdit} RETURNING document_id`;
        if (updated.length === 0) return yield* new PluginCollectionError({ reason: "conflict" });
      }),
    )
    .pipe(Effect.mapError((error) => (isCollectionError(error) ? error : unavailableStorage())));
});

const inboxStatuses = ["completed", "failed", "interrupted"] as const;

export const listInbox = Effect.fn("PluginDocuments.listInbox")(function* ([
  plugin,
  collection,
  ,
  project,
  owner,
]: Address) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT thread.thread_id AS threadId, run.run_id AS runId,
      thread.title, run.status AS outcome, run.completed_at AS finishedAt,
      COALESCE(receipt.status, 'Unread') AS status,
      COALESCE((
        SELECT substr(json_extract(item.payload_json, '$.text'), 1, 1200)
        FROM orchestration_v2_projection_turn_items item
        WHERE item.run_id = run.run_id AND item.type = 'assistant_message'
        ORDER BY item.ordinal DESC
        LIMIT 1
      ), '') AS summary
    FROM orchestration_v2_projection_threads thread
    JOIN orchestration_v2_projection_runs run ON run.run_id = (
      SELECT candidate.run_id FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = thread.thread_id AND candidate.completed_at IS NOT NULL
        AND candidate.status IN ${sql.in(inboxStatuses)}
      ORDER BY candidate.ordinal DESC
      LIMIT 1
    )
    LEFT JOIN plugin_inbox_status receipt
      ON receipt.plugin_id = ${plugin} AND receipt.collection_id = ${collection}
      AND receipt.owner = ${owner} AND receipt.project_id = ${project}
      AND receipt.thread_id = thread.thread_id AND receipt.run_id = run.run_id
    WHERE thread.project_id = ${project} AND thread.deleted_at IS NULL
    ORDER BY run.completed_at DESC, thread.thread_id
    LIMIT ${limit}
  `.pipe(Effect.mapError(unavailableStorage));
  return yield* decodeInbox(rows).pipe(Effect.mapError(unavailableStorage));
});

const setInboxStatus = Effect.fn("PluginDocuments.setInboxStatus")(function* (
  [plugin, collection, , project, owner]: Address,
  command: Extract<PluginCollectionMutation["command"], { kind: "inbox-status" }>,
) {
  const sql = yield* SqlClient.SqlClient;
  const changed = yield* sql`
    INSERT INTO plugin_inbox_status (plugin_id, collection_id, owner, project_id, thread_id, run_id, status)
    SELECT ${plugin}, ${collection}, ${owner}, ${project}, thread.thread_id, ${command.runId}, ${command.status}
    FROM orchestration_v2_projection_threads thread
    WHERE thread.thread_id = ${command.threadId} AND thread.project_id = ${project}
      AND thread.deleted_at IS NULL AND ${command.runId} = (
        SELECT candidate.run_id FROM orchestration_v2_projection_runs candidate
        WHERE candidate.thread_id = thread.thread_id AND candidate.completed_at IS NOT NULL
          AND candidate.status IN ${sql.in(inboxStatuses)}
        ORDER BY candidate.ordinal DESC
        LIMIT 1
      )
    ON CONFLICT (plugin_id, collection_id, owner, project_id, thread_id)
    DO UPDATE SET run_id = excluded.run_id, status = excluded.status
    RETURNING thread_id
  `.pipe(Effect.mapError(unavailableStorage));
  if (changed.length === 0) return yield* new PluginCollectionError({ reason: "conflict" });
});

export const listQaEvidence = Effect.fn("PluginDocuments.listQaEvidence")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    itemId: string;
    runId: string | null;
    command: string;
    status: string;
    exitCode: number | null;
    output: string;
    updatedAt: string;
  }>`
    SELECT turn_item_id AS itemId, run_id AS runId, status, updated_at AS updatedAt,
      COALESCE(substr(json_extract(payload_json, '$.input'), 1, 1024), '') AS command,
      json_extract(payload_json, '$.exitCode') AS exitCode,
      COALESCE(substr(json_extract(payload_json, '$.output'), -1800), '') AS output
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} AND type = 'command_execution'
      AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
    ORDER BY ordinal DESC
    LIMIT 120
  `.pipe(Effect.mapError(unavailableStorage));
  const evidence = rows
    .flatMap(({ status, ...row }) => {
      const failedTests = countFailedTests(row.output);
      if (!commandRunsTests(row.command) && failedTests === undefined) return [];
      const outcome =
        status === "failed" ||
        (row.exitCode !== null && row.exitCode !== 0) ||
        (failedTests ?? 0) > 0
          ? "failed"
          : status === "completed" && row.exitCode === 0
            ? "passed"
            : "unknown";
      return [{ ...row, outcome }];
    })
    .slice(0, 30);
  return yield* decodeQa(evidence).pipe(Effect.mapError(unavailableStorage));
});
