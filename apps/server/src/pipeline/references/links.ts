import {
  PipelineKnowledgeInvalid,
  type PipelineReferenceLink,
} from "@t3tools/contracts/pipelineKnowledge";
import {
  extractReferences,
  formatMessageUri,
  parseReferenceUri,
  replaceReferenceTokens,
} from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { stripSecretNotes } from "../crystal/model.ts";
import { messageRows, type KnowledgeMessage } from "../messages.ts";

const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

type LinkInput = { readonly fromUri: string; readonly toUri: string; readonly label?: string };
type Backlink = PipelineReferenceLink & {
  readonly threadTitle: string | null;
  readonly excerpt: { before: string; match: string; after: string } | null;
};

export class ReferenceLinks extends Context.Service<
  ReferenceLinks,
  {
    readonly drain: () => Effect.Effect<number, SqlError.SqlError>;
    readonly indexBody: (
      uri: string,
      text: string,
      at: string,
      threadId?: string | null,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly addManual: (
      input: LinkInput,
    ) => Effect.Effect<void, PipelineKnowledgeInvalid | SqlError.SqlError>;
    readonly removeManual: (
      input: LinkInput,
    ) => Effect.Effect<void, PipelineKnowledgeInvalid | SqlError.SqlError>;
    readonly backlinks: (
      uri: string,
      limit?: number,
    ) => Effect.Effect<readonly Backlink[], SqlError.SqlError>;
    readonly outlinks: (
      uri: string,
      limit?: number,
    ) => Effect.Effect<readonly PipelineReferenceLink[], SqlError.SqlError>;
    readonly neighborsBatch: (
      uris: readonly string[],
      limit?: number,
    ) => Effect.Effect<
      ReadonlyMap<
        string,
        {
          readonly incoming: readonly PipelineReferenceLink[];
          readonly outgoing: readonly PipelineReferenceLink[];
        }
      >,
      SqlError.SqlError
    >;
    readonly counts: (
      uris: readonly string[],
    ) => Effect.Effect<ReadonlyMap<string, number>, SqlError.SqlError>;
  }
>()("t3/pipeline/references/links/ReferenceLinks") {}

function excerptAround(text: string, uri: string): Backlink["excerpt"] {
  const hit = extractReferences(text).find((token) => token.ref.uri === uri);
  if (!hit) return null;
  const before = replaceReferenceTokens(text.slice(0, hit.start));
  const after = replaceReferenceTokens(text.slice(hit.end));
  return {
    before: (before.length > 90 ? "…" : "") + before.slice(-90).replace(/\s+/g, " "),
    match: `@${hit.label}`,
    after: after.slice(0, 90).replace(/\s+/g, " ") + (after.length > 90 ? "…" : ""),
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = sql`l.from_uri AS fromUri, l.to_uri AS toUri, l.to_kind AS toKind,
    l.source, l.thread_id AS threadId, l.message_id AS messageId, l.role, l.label, l.created_at AS createdAt`;

  const insert = (edge: PipelineReferenceLink) => {
    const target = parseReferenceUri(edge.toUri);
    const toThread =
      target?.kind === "thread" || target?.kind === "message" ? target.segments[0] : null;
    const toMessage = target?.kind === "message" ? target.segments[1] : null;
    return sql`
      INSERT INTO pipeline_reference_links
        (from_uri, to_uri, to_kind, source, thread_id, message_id, role, label, created_at, to_thread_id, to_message_id)
      SELECT ${edge.fromUri}, ${edge.toUri}, ${edge.toKind}, ${edge.source}, ${edge.threadId}, ${edge.messageId},
             ${edge.role}, ${edge.label}, ${edge.createdAt}, ${toThread ?? null}, ${toMessage ?? null}
      WHERE NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${toThread ?? null} AND deleted_at IS NOT NULL
      )
      ON CONFLICT (from_uri, to_uri, source) DO UPDATE SET label = excluded.label
    `;
  };

  const replace = Effect.fn("ReferenceLinks.replace")(function* (
    fromUri: string,
    text: string,
    edge: Pick<PipelineReferenceLink, "source" | "createdAt" | "threadId" | "messageId" | "role">,
  ) {
    const tokens = new Map<string, { toKind: PipelineReferenceLink["toKind"]; label: string }>();
    for (const { ref, label } of extractReferences(text)) {
      if (ref.uri !== fromUri && !tokens.has(ref.uri))
        tokens.set(ref.uri, { toKind: ref.kind, label });
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        DELETE FROM pipeline_reference_links WHERE from_uri = ${fromUri} AND source = ${edge.source}
          AND to_uri NOT IN (SELECT value FROM json_each(${encodeStrings([...tokens.keys()])}))
      `;
        for (const [toUri, token] of tokens) {
          yield* insert({ fromUri, toUri, ...token, ...edge });
        }
      }),
    );
  });

  const drain = Effect.fn("ReferenceLinks.drain")(function* () {
    const [pending] = yield* sql`SELECT 1 FROM pipeline_reference_index_queue LIMIT 1`;
    if (!pending) return 0;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const queue = yield* sql<{
          message_id: string;
        }>`SELECT message_id FROM pipeline_reference_index_queue LIMIT 64`;
        if (queue.length === 0) return 0;
        const ids = encodeStrings(queue.map((row) => row.message_id));
        const messages = yield* sql<KnowledgeMessage>`
        ${messageRows(sql)} AND m.message_id IN (SELECT value FROM json_each(${ids}))
      `;
        for (const message of messages) {
          yield* replace(formatMessageUri(message.threadId, message.id), message.text, {
            source: "message",
            createdAt: message.createdAt,
            threadId: message.threadId,
            messageId: message.id,
            role: message.role,
          });
        }
        yield* sql`
        DELETE FROM pipeline_reference_links
        WHERE source = 'message' AND message_id IN (SELECT value FROM json_each(${ids}))
          AND message_id NOT IN (SELECT value FROM json_each(${encodeStrings(messages.map(({ id }) => id))}))
      `;
        yield* sql`DELETE FROM pipeline_reference_index_queue WHERE message_id IN (SELECT value FROM json_each(${ids}))`;
        return queue.length;
      }),
    );
  });

  const indexBody = Effect.fn("ReferenceLinks.indexBody")(function* (
    uri: string,
    text: string,
    at: string,
    threadId: string | null = null,
  ) {
    yield* replace(uri, text, {
      source: "body",
      createdAt: at,
      threadId,
      messageId: null,
      role: null,
    });
  });

  const addManual = Effect.fn("ReferenceLinks.addManual")(function* (input: LinkInput) {
    const from = parseReferenceUri(input.fromUri);
    const to = parseReferenceUri(input.toUri);
    if (!from || !to || from.uri === to.uri)
      return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
    yield* insert({
      fromUri: from.uri,
      toUri: to.uri,
      toKind: to.kind,
      source: "manual",
      label: input.label ?? null,
      threadId:
        from.kind === "message" || from.kind === "thread" ? (from.segments[0] ?? null) : null,
      messageId: from.kind === "message" ? (from.segments[1] ?? null) : null,
      role: null,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    });
  });

  const removeManual = Effect.fn("ReferenceLinks.removeManual")(function* (input: LinkInput) {
    const from = parseReferenceUri(input.fromUri);
    const to = parseReferenceUri(input.toUri);
    if (!from || !to) return yield* new PipelineKnowledgeInvalid({ code: "invalid_uri" });
    yield* sql`DELETE FROM pipeline_reference_links WHERE from_uri = ${from.uri} AND to_uri = ${to.uri} AND source = 'manual'`;
  });

  const backlinks = Effect.fn("ReferenceLinks.backlinks")(function* (uri: string, limit = 50) {
    const canonical = parseReferenceUri(uri)?.uri ?? uri;
    const rows = yield* sql<
      PipelineReferenceLink & { threadTitle: string | null; text: string | null }
    >`
      SELECT ${cols}, t.title AS threadTitle,
        coalesce(json_extract(m.payload_json, '$.text'), s.text, (
          SELECT group_concat(json_extract(value, '$.value'), char(10)) FROM json_each(c.checklist)
        )) AS text
      FROM pipeline_reference_links l
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = l.thread_id
      LEFT JOIN orchestration_v2_projection_messages m ON m.message_id = l.message_id AND l.source = 'message'
      LEFT JOIN pipeline_snippets s ON l.from_uri LIKE 'pipeline://snippet/%'
        AND s.id = substr(l.from_uri, length('pipeline://snippet/') + 1) AND l.source = 'body'
      LEFT JOIN pipeline_crystals c ON l.from_uri LIKE 'pipeline://crystal/%'
        AND c.id = substr(l.from_uri, length('pipeline://crystal/') + 1) AND l.source = 'body'
      WHERE l.to_uri = ${canonical}
      ORDER BY l.created_at DESC, l.from_uri, l.source LIMIT ${limit}
    `;
    return rows.map(({ text, ...edge }) => ({
      ...edge,
      excerpt:
        text === null
          ? null
          : excerptAround(edge.source === "message" ? stripSecretNotes(text) : text, canonical),
    }));
  });

  const outlinks = Effect.fn("ReferenceLinks.outlinks")(function* (uri: string, limit = 100) {
    return yield* sql<PipelineReferenceLink>`
      SELECT ${cols} FROM pipeline_reference_links l WHERE from_uri = ${parseReferenceUri(uri)?.uri ?? uri}
      ORDER BY created_at DESC, to_uri, source LIMIT ${limit}
    `;
  });

  const neighborsBatch = Effect.fn("ReferenceLinks.neighborsBatch")(function* (
    uris: readonly string[],
    limit = 20,
  ) {
    const result = new Map<
      string,
      { readonly incoming: PipelineReferenceLink[]; readonly outgoing: PipelineReferenceLink[] }
    >();
    if (uris.length === 0) return result;
    const encoded = encodeStrings(uris);
    const [incomingRows, outgoingRows] = yield* Effect.all([
      sql<PipelineReferenceLink>`
        WITH ranked AS (
          SELECT ${cols},
            row_number() OVER (PARTITION BY l.to_uri ORDER BY l.created_at DESC, l.from_uri, l.source) AS rn
          FROM pipeline_reference_links l
          WHERE l.to_uri IN (SELECT value FROM json_each(${encoded}))
        )
        SELECT fromUri, toUri, toKind, source, threadId, messageId, role, label, createdAt
        FROM ranked WHERE rn <= ${limit} ORDER BY toUri, rn
      `,
      sql<PipelineReferenceLink>`
        WITH ranked AS (
          SELECT ${cols},
            row_number() OVER (PARTITION BY l.from_uri ORDER BY l.created_at DESC, l.to_uri, l.source) AS rn
          FROM pipeline_reference_links l
          WHERE l.from_uri IN (SELECT value FROM json_each(${encoded}))
        )
        SELECT fromUri, toUri, toKind, source, threadId, messageId, role, label, createdAt
        FROM ranked WHERE rn <= ${limit} ORDER BY fromUri, rn
      `,
    ]);
    for (const uri of uris) result.set(uri, { incoming: [], outgoing: [] });
    for (const row of incomingRows) result.get(row.toUri)?.incoming.push(row);
    for (const row of outgoingRows) result.get(row.fromUri)?.outgoing.push(row);
    return result;
  });

  const counts = Effect.fn("ReferenceLinks.counts")(function* (uris: readonly string[]) {
    if (uris.length === 0) return new Map<string, number>();
    const rows = yield* sql<{ uri: string; count: number }>`
      SELECT to_uri AS uri, count(*) AS count FROM pipeline_reference_links
      WHERE to_uri IN (SELECT value FROM json_each(${encodeStrings(uris)})) GROUP BY to_uri
    `;
    return new Map(rows.map(({ uri, count }) => [uri, count] as const));
  });

  return ReferenceLinks.of({
    drain,
    indexBody,
    addManual,
    removeManual,
    backlinks,
    outlinks,
    neighborsBatch,
    counts,
  });
});

export const layer = Layer.effect(ReferenceLinks, make);
