import {
  ProjectId,
  ThreadId,
  type FleetFeedItem,
  type FleetFeedRepo,
  type FleetFeedThread,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { defaultRemoteUrlForRepo, normalizeRepoIdentifier } from "./FleetIndexDb.ts";

const MAX_MESSAGE_CHARS = 4000;
const MAX_TOOL_SUMMARY_CHARS = 600;
const TOOL_ITEM_TYPES = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
] as const;

function clamp(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1)}…`;
}

function tryParseJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractStringFields(value: unknown, keys: ReadonlyArray<string>): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractStringFields(entry, keys)).slice(0, 8);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const collected: string[] = [];
    for (const key of keys) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        collected.push(candidate.trim());
      } else if (Array.isArray(candidate)) {
        for (const item of candidate.slice(0, 6)) {
          if (typeof item === "string" && item.trim().length > 0) {
            collected.push(item.trim());
          } else if (item && typeof item === "object") {
            const nestedPath =
              (item as Record<string, unknown>).path ??
              (item as Record<string, unknown>).filePath ??
              (item as Record<string, unknown>).file;
            if (typeof nestedPath === "string" && nestedPath.trim().length > 0) {
              collected.push(nestedPath.trim());
            }
          }
        }
      }
    }
    return collected;
  }
  return [];
}

/** Build a compact searchable summary of a tool turn item (tool name, command, paths, patterns). */
export function summarizeToolTurnItem(
  type: string,
  payloadJson: string,
): string | null {
  const payload = tryParseJson(payloadJson);
  if (!payload) return null;

  const parts: string[] = [];
  const toolName =
    typeof payload.toolName === "string" && payload.toolName.trim().length > 0
      ? payload.toolName.trim()
      : type;
  parts.push(toolName);

  if (typeof payload.title === "string" && payload.title.trim().length > 0) {
    parts.push(payload.title.trim());
  }

  const inputDetails = extractStringFields(payload.input, [
    "command",
    "cmd",
    "CommandLine",
    "path",
    "Path",
    "filePath",
    "file",
    "target",
    "query",
    "pattern",
    "url",
  ]);
  if (inputDetails.length > 0) {
    parts.push(...inputDetails);
  }

  const extraDetails = extractStringFields(payload, [
    "command",
    "path",
    "filePath",
    "pattern",
    "patterns",
    "files",
    "changes",
    "query",
  ]);
  for (const detail of extraDetails) {
    if (!parts.includes(detail)) {
      parts.push(detail);
    }
  }

  const summary = clamp(parts.join(" · "), MAX_TOOL_SUMMARY_CHARS);
  return summary.length > 0 ? summary : null;
}

export interface LocalIndexSnapshot {
  readonly threads: ReadonlyArray<FleetFeedThread>;
  readonly items: ReadonlyArray<FleetFeedItem>;
  readonly repos: ReadonlyArray<FleetFeedRepo>;
  readonly nextCursor: string | null;
}

/**
 * Reads local `statev2.sqlite` projections (strictly read-only `SELECT`s) and produces an
 * incremental delta of threads (including archived & settled, skipping subagents),
 * user/assistant messages, tool-call summaries, and local git repositories.
 */
export const scanLocalState = Effect.fn("FleetIndexer.scanLocalState")(function* (input: {
  readonly since: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const repoResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  const projects = yield* projectStore.list().pipe(Effect.orElseSucceed(() => []));

  const projectMeta = new Map<
    string,
    {
      readonly projectId: ProjectId;
      readonly title: string;
      readonly workspaceRoot: string;
      readonly repository: string | null;
      readonly remoteUrl: string | null;
      readonly defaultBranch: string | null;
    }
  >();

  const repos: FleetFeedRepo[] = [];

  for (const project of projects) {
    const identity = yield* repoResolver
      .resolve(project.workspaceRoot)
      .pipe(Effect.orElseSucceed(() => null));
    const rawRepo = identity?.locator.remoteUrl ?? identity?.canonicalKey ?? null;
    const normalizedRepo = rawRepo ? normalizeRepoIdentifier(rawRepo) : null;
    const remoteUrl =
      identity?.locator.remoteUrl ??
      (normalizedRepo ? defaultRemoteUrlForRepo(normalizedRepo) : null);

      projectMeta.set(project.projectId, {
        projectId: project.projectId,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        repository: normalizedRepo,
        remoteUrl,
        defaultBranch: null,
      });

      if (normalizedRepo) {
        repos.push({
          repository: normalizedRepo,
          remoteUrl,
          title: project.title,
          defaultBranch: null,
          dir: null,
          path: null,
          skip: false,
          projectId: project.projectId,
          workspaceRoot: project.workspaceRoot,
        });
      }
    }

    const sinceParam = input.since ?? "";

    // Fetch all non-deleted threads (including archived & settled!) modified since cursor.
    const threadRows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly title: string;
      readonly created_at: string;
      readonly updated_at: string;
      readonly archived_at: string | null;
      readonly payload_json: string;
    }>`
      SELECT thread_id, project_id, title, created_at, updated_at, archived_at, payload_json
      FROM orchestration_v2_projection_threads
      WHERE deleted_at IS NULL
        AND updated_at > ${sinceParam}
      ORDER BY updated_at ASC
    `.pipe(Effect.orElseSucceed(() => []));

    const skippedSubagentThreadIds = new Set<string>();
    const threads: FleetFeedThread[] = [];
    let maxUpdatedAt: string | null = input.since;

    for (const row of threadRows) {
      const payload = tryParseJson(row.payload_json);
      // Skip subagent / child delegated threads to keep fleet search focused on top-level threads.
      const isSubagent =
        (typeof payload?.parentThreadId === "string" && payload.parentThreadId.length > 0) ||
        payload?.threadKind === "subagent" ||
        payload?.isSubagent === true;
      if (isSubagent) {
        skippedSubagentThreadIds.add(row.thread_id);
        continue;
      }

      const project = projectMeta.get(row.project_id);
      const branch =
        typeof payload?.branch === "string" && payload.branch.trim().length > 0
          ? payload.branch.trim()
          : null;
      const settled =
        payload?.settledOverride === "settled" ||
        (typeof payload?.settledAt === "string" && payload.settledAt.length > 0);

      threads.push({
        threadId: ThreadId.make(row.thread_id),
        projectId: ProjectId.make(row.project_id),
        projectTitle: project?.title ?? "Workspace",
        repository: project?.repository ?? null,
        title: row.title || "Untitled thread",
        branch,
        archived: row.archived_at !== null,
        settled,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });

      if (!maxUpdatedAt || row.updated_at > maxUpdatedAt) {
        maxUpdatedAt = row.updated_at;
      }
    }

    // Fetch user & assistant messages modified since cursor (extracting only text in SQLite).
    const messageRows = yield* sql<{
      readonly message_id: string;
      readonly thread_id: string;
      readonly role: string;
      readonly created_at: string;
      readonly updated_at: string;
      readonly message_text: string | null;
    }>`
      SELECT
        m.message_id,
        m.thread_id,
        m.role,
        m.created_at,
        m.updated_at,
        substr(COALESCE(json_extract(m.payload_json, '$.text'), ''), 1, ${MAX_MESSAGE_CHARS + 64}) AS message_text
      FROM orchestration_v2_projection_messages m
      JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
      WHERE t.deleted_at IS NULL
        AND m.role IN ('user', 'assistant')
        AND m.updated_at > ${sinceParam}
      ORDER BY m.updated_at ASC
    `.pipe(Effect.orElseSucceed(() => []));

    const items: FleetFeedItem[] = [];

    for (const row of messageRows) {
      if (skippedSubagentThreadIds.has(row.thread_id)) continue;
      const text = clamp(row.message_text ?? "", MAX_MESSAGE_CHARS);
      if (!text) continue;
      items.push({
        itemId: `msg:${row.message_id}`,
        threadId: ThreadId.make(row.thread_id),
        source: row.role === "user" ? "user" : "assistant",
        text,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
      if (!maxUpdatedAt || row.updated_at > maxUpdatedAt) {
        maxUpdatedAt = row.updated_at;
      }
    }

    // Fetch tool-call turn items modified since cursor — project only lightweight fields in SQLite
    // so multi-megabyte command output blobs are never loaded into memory.
    const toolRows = yield* sql<{
      readonly turn_item_id: string;
      readonly thread_id: string;
      readonly type: string;
      readonly updated_at: string;
      readonly tool_name: string | null;
      readonly tool_title: string | null;
      readonly tool_input: string | null;
      readonly tool_extra: string | null;
    }>`
      SELECT
        i.turn_item_id,
        i.thread_id,
        i.type,
        i.updated_at,
        json_extract(i.payload_json, '$.toolName') AS tool_name,
        json_extract(i.payload_json, '$.title') AS tool_title,
        substr(COALESCE(json_extract(i.payload_json, '$.input'), ''), 1, 600) AS tool_input,
        substr(
          COALESCE(
            json_extract(i.payload_json, '$.command'),
            json_extract(i.payload_json, '$.files'),
            json_extract(i.payload_json, '$.changes'),
            json_extract(i.payload_json, '$.patterns'),
            json_extract(i.payload_json, '$.pattern'),
            json_extract(i.payload_json, '$.path'),
            ''
          ),
          1,
          400
        ) AS tool_extra
      FROM orchestration_v2_projection_turn_items i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.thread_id
      WHERE t.deleted_at IS NULL
        AND i.type IN (${TOOL_ITEM_TYPES[0]}, ${TOOL_ITEM_TYPES[1]}, ${TOOL_ITEM_TYPES[2]}, ${TOOL_ITEM_TYPES[3]}, ${TOOL_ITEM_TYPES[4]})
        AND i.updated_at > ${sinceParam}
      ORDER BY i.updated_at ASC
    `.pipe(Effect.orElseSucceed(() => []));

    for (const row of toolRows) {
      if (skippedSubagentThreadIds.has(row.thread_id)) continue;
      const parts = [
        row.tool_name?.trim() || row.type,
        row.tool_title?.trim() || "",
        row.tool_input?.trim() || "",
        row.tool_extra?.trim() || "",
      ].filter(Boolean);
      const summary = clamp(parts.join(" · "), MAX_TOOL_SUMMARY_CHARS);
      if (!summary) continue;
      items.push({
        itemId: `tool:${row.turn_item_id}`,
        threadId: ThreadId.make(row.thread_id),
        source: "tool",
        text: summary,
        createdAt: row.updated_at,
        updatedAt: row.updated_at,
      });
      if (!maxUpdatedAt || row.updated_at > maxUpdatedAt) {
        maxUpdatedAt = row.updated_at;
      }
    }

    return {
      threads,
      items,
      repos,
      nextCursor: maxUpdatedAt,
    } satisfies LocalIndexSnapshot;
});
