import {
  EnvironmentId,
  ThreadId,
  WorkstreamError,
  type WorkstreamDigest,
  type WorkstreamEvidence,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export function stepHint(text: string): WorkstreamEvidence["stepHint"] {
  if (/\bbabysit(?:-pr)?\b/i.test(text)) return "babysit";
  if (/\bfull[ -]send\b/i.test(text)) return "full-send";
  if (/\b(?:code[ -])?architect\b/i.test(text)) return "architect";
  if (/\b(?:dive|lab)\b/i.test(text)) return "dive";
}
export const readEvidence = Effect.fn("WorkstreamEvidence.read")(function* (
  environmentId: EnvironmentId,
  threadIds?: readonly ThreadId[],
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    thread_id: string;
    title: string;
    parent: string | null;
    relationship: string | null;
    side_chat: number | null;
    root: string | null;
    first: string | null;
    hints: string | null;
  }>`
    SELECT t.thread_id, t.title,
      json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent,
      json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship,
      json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat,
      json_extract(t.payload_json, '$.lineage.rootThreadId') AS root,
      (SELECT json_object('sender', json_extract(m.payload_json,'$.senderThreadId'), 'linked', json_extract(m.payload_json,'$.linkedSender'), 'scheduled', json_extract(m.payload_json,'$.scheduledTaskId')) FROM orchestration_v2_projection_messages m WHERE m.thread_id=t.thread_id AND m.role='user' ORDER BY m.created_at, m.message_id LIMIT 1) AS first,
      (SELECT group_concat(text, ' ') FROM (SELECT substr(json_extract(m.payload_json,'$.text'),1,800) AS text FROM orchestration_v2_projection_messages m WHERE m.thread_id=t.thread_id AND m.role='user' AND json_extract(m.payload_json,'$.createdBy')='user' ORDER BY m.created_at DESC LIMIT 8)) AS hints
    FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NULL ${threadIds ? sql`AND ${sql.in("t.thread_id", threadIds)}` : sql``}
  `.pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "evidence", cause })));
  const firsts = rows.map(
    (r) =>
      JSON.parse(r.first ?? "{}") as {
        sender?: string;
        linked?: { environmentId: string; threadId: string };
        scheduled?: string;
      },
  );
  const senderIds = firsts.flatMap((f) =>
    f.linked
      ? f.linked.environmentId === environmentId
        ? [f.linked.threadId]
        : []
      : f.sender
        ? [f.sender]
        : [],
  );
  const ancestors = senderIds.length
    ? yield* sql<{
        thread_id: string;
        parent: string | null;
        relationship: string | null;
        side_chat: number | null;
      }>`WITH RECURSIVE ancestors(thread_id,parent,relationship,side_chat) AS (
    SELECT thread_id,json_extract(payload_json,'$.lineage.parentThreadId'),json_extract(payload_json,'$.lineage.relationshipToParent'),json_extract(payload_json,'$.lineage.sideChat')
    FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND ${sql.in("thread_id", senderIds)}
    UNION
    SELECT t.thread_id,json_extract(t.payload_json,'$.lineage.parentThreadId'),json_extract(t.payload_json,'$.lineage.relationshipToParent'),json_extract(t.payload_json,'$.lineage.sideChat')
    FROM orchestration_v2_projection_threads t JOIN ancestors a ON t.thread_id=a.parent
    WHERE t.deleted_at IS NULL AND (a.relationship='subagent' OR a.side_chat=1)
  ) SELECT * FROM ancestors`.pipe(
        Effect.mapError((cause) => new WorkstreamError({ stage: "evidence", cause })),
      )
    : [];
  const byId = new Map(ancestors.map((r) => [r.thread_id, r]));
  const listedSender = (start: string) => {
    let id = start;
    const seen = new Set<string>();
    while (!seen.has(id)) {
      seen.add(id);
      const r = byId.get(id);
      if (!r?.parent || (r.relationship !== "subagent" && !r.side_chat)) break;
      id = r.parent;
    }
    return id;
  };
  return rows
    .filter((r) => !r.parent || r.relationship === "fork")
    .map((r): WorkstreamEvidence => {
      const first = JSON.parse(r.first ?? "{}") as {
        sender?: string;
        linked?: { environmentId: string; threadId: string };
        scheduled?: string;
      };
      const sender = first.linked
        ? {
            environmentId: EnvironmentId.make(first.linked.environmentId),
            threadId: ThreadId.make(
              first.linked.environmentId === environmentId
                ? listedSender(first.linked.threadId)
                : first.linked.threadId,
            ),
          }
        : first.sender
          ? { environmentId, threadId: ThreadId.make(listedSender(first.sender)) }
          : undefined;
      const hint = stepHint(`${r.title} ${r.hints ?? ""}`);
      return {
        environmentId,
        threadId: ThreadId.make(r.thread_id),
        scheduled: !!first.scheduled,
        ...(sender ? { launchedBy: sender } : {}),
        ...(hint ? { stepHint: hint } : {}),
      };
    });
});
export const readDigests = Effect.fn("WorkstreamEvidence.digest")(function* (
  environmentId: EnvironmentId,
  threadIds: readonly ThreadId[],
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(threadIds.slice(0, 300), (threadId) =>
    Effect.gen(function* () {
      const titles = yield* sql<{
        title: string;
        settled_at: string | null;
      }>`SELECT title,json_extract(payload_json,'$.settledAt') AS settled_at FROM orchestration_v2_projection_threads WHERE thread_id=${threadId} AND deleted_at IS NULL`;
      if (!titles[0]) return [];
      const counts = yield* sql<{ owners: number; assistants: number }>`
      SELECT COALESCE(SUM(role='user' AND json_extract(payload_json,'$.createdBy')='user'),0) AS owners,
        COUNT(DISTINCT CASE WHEN role='assistant' AND streaming=0 AND (run_id IS NULL OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=m.run_id AND r.status='completed')) THEN COALESCE(run_id,message_id) END) AS assistants
      FROM orchestration_v2_projection_messages m WHERE thread_id=${threadId}`;
      const first = yield* sql<{
        text: string;
      }>`SELECT substr(json_extract(payload_json,'$.text'),1,600) AS text FROM orchestration_v2_projection_messages WHERE thread_id=${threadId} AND role='user' ORDER BY created_at,message_id LIMIT 1`;
      const owners = yield* sql<{
        text: string;
      }>`SELECT substr(json_extract(payload_json,'$.text'),1,800) AS text FROM orchestration_v2_projection_messages WHERE thread_id=${threadId} AND role='user' AND json_extract(payload_json,'$.createdBy')='user' ORDER BY created_at DESC,message_id DESC LIMIT 3`;
      const assistant = yield* sql<{
        text: string;
      }>`SELECT substr(json_extract(payload_json,'$.text'),1,800) AS text FROM orchestration_v2_projection_messages m WHERE thread_id=${threadId} AND role='assistant' AND streaming=0 AND (run_id IS NULL OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=m.run_id AND r.status='completed')) ORDER BY created_at DESC,message_id DESC LIMIT 1`;
      const latest = yield* sql<{
        message_id: string;
      }>`SELECT message_id FROM orchestration_v2_projection_messages m WHERE thread_id=${threadId} AND ((role='user' AND json_extract(payload_json,'$.createdBy')='user') OR (role='assistant' AND streaming=0 AND (run_id IS NULL OR EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=m.run_id AND r.status='completed')))) ORDER BY created_at DESC,message_id DESC LIMIT 1`;
      const runs = yield* sql<{
        status: string;
      }>`SELECT status FROM orchestration_v2_projection_runs WHERE thread_id=${threadId} ORDER BY ordinal DESC LIMIT 1`;
      const requests = yield* sql<{
        kind: string;
      }>`SELECT json_extract(payload_json,'$.kind') AS kind FROM orchestration_v2_projection_runtime_requests WHERE thread_id=${threadId} AND status='pending' LIMIT 1`;
      const plans = yield* sql<{
        active: number;
      }>`SELECT EXISTS(SELECT 1 FROM orchestration_v2_projection_plans WHERE thread_id=${threadId} AND kind='proposed_plan' AND status='active') AS active`;
      const request = requests[0]?.kind;
      const state =
        request === "user_input"
          ? "waiting on question"
          : request === "auth_refresh"
            ? "waiting on authentication"
            : request
              ? "waiting on approval"
              : plans[0]?.active
                ? "waiting on plan"
                : titles[0].settled_at
                  ? "settled"
                  : (runs[0]?.status ?? "idle");
      const digest: WorkstreamDigest = {
        environmentId,
        threadId,
        state,
        title: titles[0].title,
        messageCount: (counts[0]?.owners ?? 0) + (counts[0]?.assistants ?? 0),
        latestMessageId: latest[0]?.message_id ?? "",
        firstUser: first[0]?.text ?? "",
        lastUser: owners[0]?.text.slice(0, 600) ?? "",
        ownerMessages: owners.toReversed().map((m) => m.text),
        lastAssistant: assistant[0]?.text ?? "",
        finished: (counts[0]?.assistants ?? 0) > 0,
      };
      return [digest];
    }).pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "digest", cause }))),
  ).pipe(Effect.map((rows) => rows.flat()));
});
