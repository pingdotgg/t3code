// `t3 export turns` reads the local database through a read-only connection, so a monitor can
// follow every provider's turns without reading each provider's transcript format.
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { turnCheckOf } from "../orchestration-v2/TurnEndCheckReactor.ts";

type Json = Record<string, unknown>;
type ExportLine = Json & { readonly kind: string };

const BATCH_EVENTS = 5000;
const INPUT_LIMIT = 20_000;
const RESULT_HEAD = 2000;

const parse = (text: string | null | undefined): Json => {
  if (!text) return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Json) : {};
  } catch {
    return {};
  }
};
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const obj = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const asText = (value: unknown): string | undefined =>
  value === undefined || value === null
    ? undefined
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

/** A long text cut to `limit` characters, with its true length kept beside it. */
const clip = (text: string | undefined, limit: number) =>
  text === undefined
    ? {}
    : text.length <= limit
      ? { text, length: text.length }
      : { text: text.slice(0, limit), length: text.length, cut: true };

const durationMs = (startedAt: unknown, completedAt: unknown): number | undefined => {
  const start = Date.parse(str(startedAt) ?? "");
  const end = Date.parse(str(completedAt) ?? "");
  return Number.isFinite(start) && Number.isFinite(end) ? end - start : undefined;
};

/** A tool call line from a turn item, or null for items that are no tool call. */
function toolCallLine(threadId: string, runId: string, item: Json): ExportLine | null {
  const type = str(item.type);
  const input =
    type === "command_execution" || type === "dynamic_tool"
      ? asText(item.input)
      : type === "file_change"
        ? str(item.fileName)
        : type === "file_search"
          ? asText(item.pattern)
          : type === "web_search"
            ? asText(item.query ?? item.title)
            : type === "subagent"
              ? asText(item.prompt)
              : undefined;
  if (input === undefined) return null;
  const result = asText(item.output ?? item.result ?? item.diffStr ?? item.results);
  return {
    kind: "tool_call",
    threadId,
    runId,
    itemId: str(item.id),
    providerTurnId: str(item.providerTurnId),
    at: str(item.startedAt),
    tool: str(item.toolName) ?? type,
    input: clip(input, INPUT_LIMIT),
    status: str(item.status),
    exitCode: item.exitCode,
    durationMs: durationMs(item.startedAt, item.completedAt),
    ...(result === undefined
      ? {}
      : { resultBytes: Buffer.byteLength(result), resultHead: result.slice(0, RESULT_HEAD) }),
  };
}

const effortOf = (modelSelection: Json): unknown => {
  const options = Array.isArray(modelSelection.options) ? modelSelection.options : [];
  return options.map(obj).find((option) => /effort|reasoning/i.test(str(option.id) ?? ""))?.value;
};

/**
 * Every run that completed after the `since` event sequence (and by `until`, when given), as JSON
 * lines in event order, then a cursor line naming the sequence the next call continues after.
 */
export const exportTurns = Effect.fn("TurnExport.exportTurns")(function* (input: {
  readonly since: number;
  readonly until?: string | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const lines: Array<ExportLine> = [];
  const [bounds] = yield* sql<{ readonly first: number | null }>`
    SELECT MIN(sequence) AS first FROM orchestration_events`;
  const first = bounds?.first ?? null;
  if (input.since > 0 && first !== null && input.since < first - 1) {
    lines.push({ kind: "gap", since: input.since, firstAvailable: first });
  }
  const threadLine = Effect.fnUntraced(function* (threadId: string) {
    const [thread] = yield* sql<{
      readonly payload: string;
      readonly folder: string | null;
      readonly deletedAt: string | null;
    }>`
      SELECT t.payload_json AS payload, p.workspace_root AS folder, t.deleted_at AS "deletedAt"
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId}`;
    const natives = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_provider_threads
      WHERE thread_id = ${threadId}`;
    const shell = parse(thread?.payload);
    const lineage = obj(shell.lineage);
    return {
      kind: "thread",
      threadId,
      projectId: str(shell.projectId),
      title: str(shell.title),
      projectFolder: str(shell.worktreePath) ?? thread?.folder ?? undefined,
      parentThreadId: str(lineage.parentThreadId),
      relationshipToParent: str(lineage.relationshipToParent),
      ...(thread?.deletedAt ? { deleted: true } : {}),
      nativeThreadIds: natives
        .map((row) => obj(parse(row.payload).nativeThreadRef))
        .map((ref) => ({ driver: str(ref.driver), nativeId: str(ref.nativeId) }))
        .filter((ref) => ref.nativeId !== undefined),
    } satisfies ExportLine;
  });

  const events = yield* sql<{ readonly sequence: number; readonly payload: string }>`
    SELECT sequence, payload_json AS payload FROM orchestration_events
    WHERE event_type = 'run.updated' AND sequence > ${input.since}
      AND (${input.until ?? null} IS NULL OR occurred_at <= ${input.until ?? null})
    ORDER BY sequence LIMIT ${BATCH_EVENTS}`;

  const seenRuns = new Set<string>();
  const seenThreads = new Set<string>();
  const [latest] = yield* sql<{ readonly last: number | null }>`
    SELECT MAX(sequence) AS last FROM orchestration_events`;
  // A full batch stops at its last run event; otherwise the cursor moves past every event read.
  const upTo =
    events.length === BATCH_EVENTS
      ? (events.at(-1)?.sequence ?? input.since)
      : (latest?.last ?? input.since);
  // The first run names every thread, later runs the threads created or changed since the cursor,
  // so a monitor can map every session to its thread without a turn in this window.
  const changedThreads =
    input.since === 0
      ? yield* sql<{ readonly threadId: string }>`
          SELECT thread_id AS "threadId" FROM orchestration_v2_projection_threads ORDER BY created_at`
      : yield* sql<{ readonly threadId: string }>`
          SELECT DISTINCT stream_id AS "threadId" FROM orchestration_events
          WHERE sequence > ${input.since} AND sequence <= ${upTo}
            AND event_type IN ('thread.created', 'thread.metadata-updated', 'thread.provider-switched',
              'thread.deleted', 'provider-thread.updated')`;
  for (const { threadId } of changedThreads) {
    seenThreads.add(threadId);
    lines.push(yield* threadLine(threadId));
  }
  for (const event of events) {
    const run = parse(event.payload);
    const runId = str(run.id);
    const threadId = str(run.threadId);
    if (run.status !== "completed" || runId === undefined || threadId === undefined) continue;
    if (seenRuns.has(runId)) continue;
    seenRuns.add(runId);

    if (!seenThreads.has(threadId)) {
      seenThreads.add(threadId);
      lines.push(yield* threadLine(threadId));
    }

    const [starter] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_messages
      WHERE message_id = ${str(run.userMessageId) ?? ""}`;
    const message = parse(starter?.payload);
    const providerTurns = yield* sql<{ readonly payload: string }>`
      SELECT pt.payload_json AS payload FROM orchestration_v2_projection_provider_turns pt
      JOIN orchestration_v2_projection_run_attempts a ON a.attempt_id = pt.run_attempt_id
      WHERE a.run_id = ${runId} ORDER BY pt.ordinal`;
    const modelSelection = obj(run.modelSelection);
    const turnCheck = turnCheckOf(str(run.userMessageId));
    lines.push({
      kind: "turn",
      threadId,
      runId,
      provider: str(modelSelection.instanceId) ?? str(run.provider),
      providerInstanceId: str(run.providerInstanceId),
      model: str(modelSelection.model),
      effort: effortOf(modelSelection),
      startedAt: str(run.startedAt),
      completedAt: str(run.completedAt),
      status: "completed",
      startedBy: {
        messageId: str(run.userMessageId),
        createdBy: str(message.createdBy),
        creationSource: str(message.creationSource),
        senderThreadId: str(message.senderThreadId),
        scheduledTaskId: str(message.scheduledTaskId),
        // The user's own words come as a human_message line; any other starter's text names
        // what woke the turn (a turn check, another session, a scheduled task).
        ...(str(message.createdBy) === "user" ? {} : { text: str(message.text)?.slice(0, 2000) }),
        ...(turnCheck === null ? {} : { turnCheck }),
      },
      providerTurns: providerTurns.map((row) => {
        const turn = parse(row.payload);
        return {
          providerTurnId: str(turn.id),
          model: str(turn.model),
          startedAt: str(turn.startedAt),
          completedAt: str(turn.completedAt),
          status: str(turn.status),
          tokenUsage: turn.tokenUsage,
          turnTokenUsage: turn.turnTokenUsage,
        };
      }),
    });
    if (str(message.createdBy) === "user") {
      lines.push({
        kind: "human_message",
        threadId,
        runId,
        at: str(message.createdAt),
        text: str(message.text),
      });
    }

    const items = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal`;
    for (const row of items) {
      const line = toolCallLine(threadId, runId, parse(row.payload));
      if (line !== null) lines.push(line);
    }

    const [final] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_messages
      WHERE thread_id = ${threadId} AND run_id = ${runId} AND role = 'assistant' AND streaming = 0
      ORDER BY created_at DESC, message_id DESC LIMIT 1`;
    if (final !== undefined) {
      lines.push({ kind: "final_message", threadId, runId, text: str(parse(final.payload).text) });
    }
  }

  lines.push({
    kind: "cursor",
    next: upTo,
    more: events.length === BATCH_EVENTS,
  });
  return lines;
});
