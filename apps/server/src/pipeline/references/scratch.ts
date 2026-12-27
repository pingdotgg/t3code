import {
  PipelineKnowledgeConflict,
  PipelineKnowledgeInvalid,
  PipelineKnowledgeMissing,
  type PipelineSnippet,
  type ScratchCapture,
  type ScratchItem,
  type ScratchPromote,
  type SnippetAction,
} from "@t3tools/contracts/pipelineKnowledge";
import {
  formatReferenceUri,
  parseReferenceUri,
  scratchTimeRemaining,
  SCRATCH_REFERENCE_TTL_MS,
} from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";

import * as Crystals from "../crystal/service.ts";
import { getKnowledgeMessage } from "../messages.ts";
import * as Links from "./links.ts";

type Failure =
  | SqlError.SqlError
  | PipelineKnowledgeInvalid
  | PipelineKnowledgeMissing
  | PipelineKnowledgeConflict;
type ScratchRow = Omit<ScratchItem, "uri" | "isCited" | "status"> & { readonly isCited: number };
type SnippetRow = Omit<typeof PipelineSnippet.Type, "uri">;

export class ScratchReferences extends Context.Service<
  ScratchReferences,
  {
    readonly list: (threadId?: string) => Effect.Effect<readonly ScratchItem[], SqlError.SqlError>;
    readonly get: (id: string) => Effect.Effect<ScratchItem | null, SqlError.SqlError>;
    readonly capture: (input: typeof ScratchCapture.Type) => Effect.Effect<ScratchItem, Failure>;
    readonly promote: (
      id: string,
      input: typeof ScratchPromote.Type,
    ) => Effect.Effect<{ uri: string }, Failure>;
    readonly remove: (id: string) => Effect.Effect<void, SqlError.SqlError>;
    readonly sweep: () => Effect.Effect<void, SqlError.SqlError>;
    readonly editSnippet: (
      input: typeof SnippetAction.Type,
    ) => Effect.Effect<{ id: string }, Failure>;
  }
>()("t3/pipeline/references/scratch/ScratchReferences") {}

function scratchItem(row: ScratchRow, now: number): ScratchItem {
  return {
    ...row,
    uri: formatReferenceUri("scratch", row.id),
    isCited: row.isCited === 1,
    status: scratchTimeRemaining(row.expiresAt, now).status,
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const crystals = yield* Crystals.CrystalService;
  const links = yield* Links.ReferenceLinks;
  const cited = sql`EXISTS (
    SELECT 1 FROM pipeline_reference_links WHERE to_uri = 'pipeline://scratch/' || s.id
  )`;
  const columns = sql`
    s.id, s.thread_id AS threadId, s.label, s.content, s.source_kind AS sourceKind, s.source_uri AS sourceUri,
    s.promoted_uri AS promotedUri, s.created_at AS createdAt, s.expires_at AS expiresAt, ${cited} AS isCited
  `;

  const requireThread = Effect.fn("ScratchReferences.requireThread")(function* (id: string) {
    const [found] =
      yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${id} AND deleted_at IS NULL`;
    if (!found) return yield* new PipelineKnowledgeMissing({ code: "not_found" });
  });

  const get = Effect.fn("ScratchReferences.get")(function* (id: string) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const [row] =
      yield* sql<ScratchRow>`SELECT ${columns} FROM pipeline_scratch_refs s WHERE s.id = ${id}`;
    return row ? scratchItem(row, now) : null;
  });

  const list = Effect.fn("ScratchReferences.list")(function* (threadId?: string) {
    const now = yield* DateTime.now;
    const thread =
      threadId === undefined ? sql`` : sql`AND (s.thread_id = ${threadId} OR s.thread_id IS NULL)`;
    const rows = yield* sql<ScratchRow>`
      SELECT ${columns} FROM pipeline_scratch_refs s WHERE s.expires_at > ${DateTime.formatIso(now)} ${thread}
      ORDER BY s.created_at DESC, s.id LIMIT 100
    `;
    return rows.map((row) => scratchItem(row, DateTime.toEpochMillis(now)));
  });

  const capture = Effect.fn("ScratchReferences.capture")(function* (
    input: typeof ScratchCapture.Type,
  ) {
    const source = parseReferenceUri(input.sourceUri);
    const content = input.content.trim();
    if ((input.sourceUri !== undefined && !source) || (!content && !source)) {
      return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
    }
    const now = yield* DateTime.now;
    const id = `scr_${yield* random.uuidV4()}`;
    const item: ScratchItem = {
      id,
      uri: formatReferenceUri("scratch", id),
      threadId: input.threadId ?? null,
      label:
        input.label?.trim() ||
        (content.split("\n", 1)[0] || source?.id || "Reference").slice(0, 80),
      content,
      sourceKind: source ? "reference" : "text",
      sourceUri: source?.uri ?? null,
      promotedUri: null,
      createdAt: DateTime.formatIso(now),
      expiresAt: DateTime.formatIso(DateTime.add(now, { milliseconds: SCRATCH_REFERENCE_TTL_MS })),
      status: "active",
      isCited: false,
    };

    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.threadId !== undefined) yield* requireThread(input.threadId);
        yield* sql`
        INSERT INTO pipeline_scratch_refs
          (id, thread_id, label, content, source_kind, source_uri, created_at, expires_at)
        VALUES (${id}, ${item.threadId}, ${item.label}, ${item.content}, ${item.sourceKind},
                ${item.sourceUri}, ${item.createdAt}, ${item.expiresAt})
      `;
      }),
    );
    return item;
  });

  const editSnippet = Effect.fn("ScratchReferences.editSnippet")(function* (
    input: typeof SnippetAction.Type,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (input.action === "delete") {
          yield* sql`DELETE FROM pipeline_snippets WHERE id = ${input.id}`;
          return { id: input.id };
        }
        const [saved] = input.id
          ? yield* sql<SnippetRow>`
        SELECT id, thread_id AS threadId, message_id AS messageId, title, text,
               created_at AS createdAt, updated_at AS updatedAt
        FROM pipeline_snippets WHERE id = ${input.id}
      `
          : [];
        if (input.id && !saved) return yield* new PipelineKnowledgeMissing({ code: "not_found" });
        const threadId = saved?.threadId ?? input.threadId;
        yield* requireThread(threadId);
        const messageId = input.messageId ?? saved?.messageId ?? null;
        if (messageId && !(yield* getKnowledgeMessage(sql, threadId, messageId))) {
          return yield* new PipelineKnowledgeMissing({ code: "not_found" });
        }
        if (!input.text.trim())
          return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
        const text = input.text;
        const title =
          input.title?.trim() || saved?.title || text.trim().split("\n", 1)[0]!.slice(0, 80);
        const id = saved?.id ?? `snp_${yield* random.uuidV4()}`;
        const hash = yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(text))
          .pipe(Effect.map(Hex.encode), Effect.orDie);
        yield* sql`
        INSERT INTO pipeline_snippets (id, thread_id, message_id, title, text, text_hash, created_at, updated_at)
        VALUES (${id}, ${threadId}, ${messageId}, ${title}, ${text}, ${hash}, ${at}, ${at})
        ON CONFLICT (id) DO UPDATE SET message_id = excluded.message_id, title = excluded.title,
          text = excluded.text, text_hash = excluded.text_hash, updated_at = excluded.updated_at
      `;
        yield* links.indexBody(formatReferenceUri("snippet", id), text, at, threadId);
        return { id };
      }),
    );
  });

  const promote = Effect.fn("ScratchReferences.promote")(function* (
    id: string,
    input: typeof ScratchPromote.Type,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const item = yield* get(id);
        if (!item) return yield* new PipelineKnowledgeMissing({ code: "not_found" });
        if (item.promotedUri) return { uri: item.promotedUri };
        if (item.status === "expired" && !item.isCited)
          return yield* new PipelineKnowledgeConflict({ code: "expired" });
        const content = item.sourceUri
          ? `${item.content}\n\n@[Source](${item.sourceUri})`.trim().slice(0, 50_000)
          : item.content;
        let uri: string;
        if (input.target === "seed") {
          const source = parseReferenceUri(item.sourceUri);
          const seed = yield* crystals.createSeed(item.label, {
            ...(source?.kind === "message" && source.segments[0] && source.segments[1]
              ? { threadId: source.segments[0], anchorIds: [source.segments[1]] }
              : {}),
            note: content,
          });
          uri = formatReferenceUri("crystal", seed.id);
        } else {
          const threadId = item.threadId ?? input.threadId;
          if (!threadId) return yield* new PipelineKnowledgeInvalid({ code: "invalid_input" });
          const snippet = yield* editSnippet({
            action: "save",
            threadId,
            text: content,
            title: item.label,
          });
          uri = formatReferenceUri("snippet", snippet.id);
        }
        yield* sql`UPDATE pipeline_scratch_refs SET promoted_uri = ${uri} WHERE id = ${id}`;
        return { uri };
      }),
    );
  });

  const remove = Effect.fn("ScratchReferences.remove")(function* (id: string) {
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql`UPDATE pipeline_scratch_refs SET expires_at = min(expires_at, ${at}) WHERE id = ${id}`;
  });

  const sweep = Effect.fn("ScratchReferences.sweep")(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      DELETE FROM pipeline_scratch_refs AS s WHERE s.expires_at <= ${now} AND NOT ${cited}
        AND NOT EXISTS (SELECT 1 FROM pipeline_reference_index_queue)
    `;
  });

  return ScratchReferences.of({ get, list, capture, promote, remove, sweep, editSnippet });
});

export const layer = Layer.effect(ScratchReferences, make);
