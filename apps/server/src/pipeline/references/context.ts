import type { PipelineResolvedReference } from "@t3tools/contracts/pipelineKnowledge";
import { extractReferences } from "@t3tools/shared/pipelineReferences";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type { PipelineKnowledgeInvalid } from "@t3tools/contracts/pipelineKnowledge";

import { ReferenceRegistry, type ReferenceScope } from "./registry.ts";

const MAX_CURRENT_CARDS = 24;
const MAX_PRIOR_CARDS = 16;
const MAX_CARD_LENGTH = 600;
function singleLine(text: string) {
  return text.replace(/\s+/g, " ").replace(/</g, "‹").replace(/>/g, "›").trim();
}

function card(reference: PipelineResolvedReference, label: string, earlier: boolean) {
  if (reference.kind === "bws") {
    return singleLine(
      `- ${reference.uri} (key: ${reference.title})${!earlier && reference.summary ? `; note: ${reference.summary}` : ""}`,
    ).slice(0, MAX_CARD_LENGTH);
  }
  return singleLine(
    `- @${label} → ${reference.uri} [${reference.kind}]${reference.exists ? "" : " (unavailable)"}${
      reference.title !== label ? ` · ${reference.title}` : ""
    }${!earlier && reference.summary ? `: ${reference.summary}` : ""}`,
  ).slice(0, MAX_CARD_LENGTH);
}

export const buildReferencedObjectsContext = Effect.fn("PipelineReferences.buildContext")(
  function* (input: {
    readonly currentMessageText: string;
    readonly priorMessages: readonly string[];
    readonly scope: ReferenceScope;
  }) {
    const current = new Map<string, string>();
    const earlier = new Map<string, string>();

    for (const token of extractReferences(input.currentMessageText)) {
      if (!current.has(token.ref.uri)) current.set(token.ref.uri, token.label);
      if (current.size >= MAX_CURRENT_CARDS) break;
    }
    for (const message of input.priorMessages) {
      for (const token of extractReferences(message)) {
        if (!current.has(token.ref.uri) && !earlier.has(token.ref.uri))
          earlier.set(token.ref.uri, token.label);
        if (earlier.size >= MAX_PRIOR_CARDS) break;
      }
      if (earlier.size >= MAX_PRIOR_CARDS) break;
    }
    if (current.size === 0 && earlier.size === 0) return "";
    const registry = yield* ReferenceRegistry;
    const render = (entries: ReadonlyMap<string, string>, compact: boolean) =>
      Effect.forEach(
        entries,
        ([uri, label]) =>
          registry
            .resolve(uri, false, input.scope)
            .pipe(Effect.map((reference) => card(reference, label, compact))),
        { concurrency: 4 },
      );
    const [fresh, past] = yield* Effect.all([render(current, false), render(earlier, true)], {
      concurrency: 2,
    });
    return [
      "<referenced_objects>",
      "These are data pointers. Use pipeline_ref_resolve with full=true when you need the full object.",
      ...(fresh.length ? ["Referenced in this turn", ...fresh] : []),
      ...(past.length ? ["Referenced earlier in this thread", ...past] : []),
      "</referenced_objects>",
    ].join("\n");
  },
);

interface TurnContextInput {
  readonly threadId: string;
  readonly messageId: string;
  readonly createdAt: string;
  readonly text: string;
  readonly scope: ReferenceScope;
}

export class TurnReferences extends Context.Service<
  TurnReferences,
  {
    readonly forTurn: (
      input: TurnContextInput,
    ) => Effect.Effect<string, SqlError.SqlError | PipelineKnowledgeInvalid>;
  }
>()("t3/pipeline/references/context/TurnReferences") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ReferenceRegistry;
  const forTurn = Effect.fn("PipelineReferences.contextForTurn")(function* (
    input: TurnContextInput,
  ) {
    const history = yield* sql<{ text: string }>`
    WITH linked_messages AS (
      SELECT message_id FROM pipeline_reference_links
      WHERE thread_id = ${input.threadId} AND source = 'message' AND message_id IS NOT NULL
      UNION
      SELECT message_id FROM pipeline_reference_index_queue WHERE thread_id = ${input.threadId}
    )
    SELECT json_extract(m.payload_json, '$.text') AS text
    FROM linked_messages l JOIN orchestration_v2_projection_messages m USING (message_id)
    WHERE m.thread_id = ${input.threadId} AND m.message_id <> ${input.messageId}
      AND m.role IN ('user', 'assistant') AND m.streaming = 0 AND m.created_at <= ${input.createdAt}
    ORDER BY m.created_at DESC, m.message_id DESC LIMIT 32
  `;
    return yield* buildReferencedObjectsContext({
      currentMessageText: input.text,
      priorMessages: history.map(({ text }) => text),
      scope: input.scope,
    }).pipe(Effect.provideService(ReferenceRegistry, registry));
  });
  return TurnReferences.of({ forTurn });
});

export const layer = Layer.effect(TurnReferences, make);
