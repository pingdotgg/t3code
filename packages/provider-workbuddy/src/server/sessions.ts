// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export interface WorkBuddySessionSummary {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly updatedAtMs: number;
  readonly createdAtMs: number;
  readonly transcriptPath: string | null;
}

export interface WorkBuddyTranscriptMessage {
  readonly id: string;
  readonly parentId: string | null;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly thinking: string | null;
  readonly timestamp: string | null;
  readonly model: string | null;
}

export interface WorkBuddyTranscript {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly title: string | null;
  readonly model: string | null;
  readonly messages: ReadonlyArray<WorkBuddyTranscriptMessage>;
  readonly userMessageIds: ReadonlyArray<string>;
}

interface SqliteSessionRow {
  readonly id: string;
  readonly cwd: string;
  readonly title: string | null;
  readonly custom_title: string | null;
  readonly created_at: number | null;
  readonly updated_at: number | null;
  readonly last_activity_at: number | null;
  readonly deleted_at: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractTextAndThinking(content: unknown): {
  readonly text: string;
  readonly thinking: string | null;
} {
  if (typeof content === "string") {
    return { text: content, thinking: null };
  }
  if (!Array.isArray(content)) {
    return { text: "", thinking: null };
  }
  const textParts: Array<string> = [];
  const thinkingParts: Array<string> = [];
  for (const part of content) {
    const record = asRecord(part);
    if (!record) continue;
    if (
      (record.type === "text" || record.type === "input_text" || record.type === "output_text") &&
      typeof record.text === "string"
    ) {
      textParts.push(record.text);
    } else if (record.type === "thinking" && typeof record.thinking === "string") {
      thinkingParts.push(record.thinking);
    }
  }
  return {
    text: textParts.join("\n").trim(),
    thinking: thinkingParts.length > 0 ? thinkingParts.join("\n").trim() : null,
  };
}

export function parseWorkBuddyTranscriptContent(
  rawText: string,
  fallbackSessionId = "",
): WorkBuddyTranscript {
  let resolvedSessionId: string | null = null;
  let cwd: string | null = null;
  let title: string | null = null;
  let model: string | null = null;
  const messages: Array<WorkBuddyTranscriptMessage> = [];
  const userMessageIds: Array<string> = [];

  for (const line of rawText.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    if (!record) continue;

    if (resolvedSessionId === null) {
      resolvedSessionId =
        asNonEmptyString(record.sessionId) ??
        (record.type === "session-meta" ? asNonEmptyString(record.id) : undefined) ??
        null;
    }
    if (cwd === null) {
      cwd = asNonEmptyString(record.cwd) ?? null;
    }
    const recordCustomTitle = asNonEmptyString(record.customTitle);
    const recordTitle = asNonEmptyString(record.title) ?? asNonEmptyString(record.aiTitle);
    if (recordCustomTitle) {
      title = recordCustomTitle;
    } else if (title === null && recordTitle) {
      title = recordTitle;
    }
    if (record.type === "session-meta") {
      model = asNonEmptyString(record.model) ?? model;
      continue;
    }

    // Desktop JSONL writes top-level { type: "message", role, content, id, parentId, timestamp }.
    // Headless CLI JSONL can also emit { type: "user" | "assistant", uuid, message: { role, content } }.
    const nestedMessage = asRecord(record.message);
    const roleRaw =
      record.type === "message"
        ? record.role
        : record.type === "user" || record.type === "assistant"
          ? (nestedMessage?.role ?? record.type)
          : undefined;

    if (roleRaw !== "user" && roleRaw !== "assistant" && roleRaw !== "system") {
      continue;
    }

    const content = record.type === "message" ? record.content : nestedMessage?.content;
    const { text, thinking } = extractTextAndThinking(content);
    if (text.length === 0 && thinking === null) {
      continue;
    }

    const id =
      asNonEmptyString(record.id) ??
      asNonEmptyString(record.uuid) ??
      `${roleRaw}:${messages.length + 1}`;
    const parentId =
      asNonEmptyString(record.parentId) ?? asNonEmptyString(record.parentUuid) ?? null;
    const timestamp =
      asNonEmptyString(record.timestamp) ??
      (typeof record.timestamp === "number"
        ? DateTime.formatIso(DateTime.makeUnsafe(record.timestamp))
        : null);
    const providerData = asRecord(record.providerData);
    const messageModel =
      asNonEmptyString(nestedMessage?.model) ??
      asNonEmptyString(providerData?.model) ??
      asNonEmptyString(record.model) ??
      null;
    if (messageModel) {
      model = messageModel;
    }

    if (roleRaw === "user") {
      userMessageIds.push(id);
    }
    messages.push({
      id,
      parentId,
      role: roleRaw,
      text,
      thinking,
      timestamp,
      model: messageModel,
    });
  }

  return {
    sessionId: resolvedSessionId ?? fallbackSessionId,
    cwd,
    title,
    model,
    messages,
    userMessageIds,
  };
}

export function readSqliteWorkBuddySessions(
  configDir: string,
): ReadonlyArray<WorkBuddySessionSummary> {
  const dbPath = NodePath.join(configDir, "workbuddy.db");
  let db: NodeSqlite.DatabaseSync | null = null;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 100");
    const rows = db
      .prepare(
        `SELECT id, cwd, title, custom_title, created_at, updated_at, last_activity_at, deleted_at
         FROM sessions
         WHERE deleted_at IS NULL OR deleted_at <= 0
         ORDER BY COALESCE(last_activity_at, updated_at, created_at, 0) DESC`,
      )
      .all() as unknown as ReadonlyArray<SqliteSessionRow>;
    return rows.map((row) => ({
      sessionId: row.id,
      cwd: row.cwd,
      title: row.custom_title?.trim() || row.title?.trim() || null,
      model: null,
      createdAtMs: Number(row.created_at ?? 0),
      updatedAtMs: Number(row.last_activity_at ?? row.updated_at ?? row.created_at ?? 0),
      transcriptPath: null,
    }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on already-closed read-only handles.
    }
  }
}

export const discoverWorkBuddyTranscriptFiles = Effect.fn(
  "workbuddy.discoverWorkBuddyTranscriptFiles",
)(function* (configDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const projectsDir = NodePath.join(configDir, "projects");
  const exists = yield* fs.exists(projectsDir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return [];

  const entries = yield* fs.readDirectory(projectsDir).pipe(Effect.orElseSucceed(() => []));
  const files: Array<{
    readonly filePath: string;
    readonly mtimeMs: number;
    readonly sessionId: string;
  }> = [];

  for (const entry of entries) {
    const entryPath = NodePath.join(projectsDir, entry);
    if (entry.endsWith(".jsonl")) {
      const info = yield* fs.stat(entryPath).pipe(Effect.option);
      if (info._tag === "Some" && info.value.type === "File") {
        files.push({
          filePath: entryPath,
          mtimeMs: info.value.mtime._tag === "Some" ? info.value.mtime.value.getTime() : 0,
          sessionId: entry.slice(0, -".jsonl".length),
        });
      }
      continue;
    }

    const nested = yield* fs.readDirectory(entryPath).pipe(Effect.orElseSucceed(() => []));
    for (const fileName of nested) {
      if (!fileName.endsWith(".jsonl")) continue;
      const filePath = NodePath.join(entryPath, fileName);
      const info = yield* fs.stat(filePath).pipe(Effect.option);
      if (info._tag === "Some" && info.value.type === "File") {
        files.push({
          filePath,
          mtimeMs: info.value.mtime._tag === "Some" ? info.value.mtime.value.getTime() : 0,
          sessionId: fileName.slice(0, -".jsonl".length),
        });
      }
    }
  }

  return files;
});

export const listWorkBuddySessions = Effect.fn("workbuddy.listWorkBuddySessions")(function* (
  configDir: string,
  cwdFilter?: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const normalizedFilter = cwdFilter ? NodePath.resolve(cwdFilter) : undefined;
  const byId = new Map<string, WorkBuddySessionSummary>();

  for (const row of readSqliteWorkBuddySessions(configDir)) {
    byId.set(row.sessionId, row);
  }

  const transcriptFiles = yield* discoverWorkBuddyTranscriptFiles(configDir);
  for (const file of transcriptFiles) {
    const existing = byId.get(file.sessionId);
    const raw = yield* fs.readFileString(file.filePath).pipe(Effect.orElseSucceed(() => ""));
    const parsed = parseWorkBuddyTranscriptContent(raw, file.sessionId);
    const cwd = existing?.cwd ?? parsed.cwd;
    if (!cwd) continue;
    byId.set(file.sessionId, {
      sessionId: file.sessionId,
      cwd,
      title:
        existing?.title ??
        parsed.title ??
        parsed.messages.find((m) => m.role === "user")?.text.slice(0, 80) ??
        null,
      model: parsed.model ?? existing?.model ?? null,
      createdAtMs: existing?.createdAtMs || file.mtimeMs,
      updatedAtMs: Math.max(existing?.updatedAtMs ?? 0, file.mtimeMs),
      transcriptPath: file.filePath,
    });
  }

  return Array.from(byId.values())
    .filter((session) =>
      normalizedFilter ? NodePath.resolve(session.cwd) === normalizedFilter : true,
    )
    .toSorted((left, right) => right.updatedAtMs - left.updatedAtMs);
});

export const readWorkBuddySessionTranscript = Effect.fn("workbuddy.readWorkBuddySessionTranscript")(
  function* (configDir: string, sessionId: string) {
    const fs = yield* FileSystem.FileSystem;
    const transcriptFiles = yield* discoverWorkBuddyTranscriptFiles(configDir);
    const match = transcriptFiles.find((file) => file.sessionId === sessionId);
    if (!match) {
      return null;
    }
    const raw = yield* fs.readFileString(match.filePath).pipe(Effect.orElseSucceed(() => ""));
    if (raw.length === 0) {
      return null;
    }
    return parseWorkBuddyTranscriptContent(raw, sessionId);
  },
);

export interface WorkBuddyScannerRecordLike<Content = unknown> {
  readonly type?: string | undefined;
  readonly id?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly title?: string | undefined;
  readonly aiTitle?: string | undefined;
  readonly customTitle?: string | undefined;
  readonly role?: string | undefined;
  readonly content?: Content | undefined;
  readonly model?: string | undefined;
  readonly providerData?: { readonly model?: string | undefined } | undefined;
  readonly timestamp?: string | number | undefined;
  readonly message?:
    | {
        readonly role?: string | undefined;
        readonly content?: Content | undefined;
        readonly model?: string | undefined;
      }
    | undefined;
}

const WORKBUDDY_INJECTED_BLOCK =
  /^\s*<(system-reminder|task-notification)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/;

/** Strip WorkBuddy's leading injected context tags before deriving a thread title. */
export function stripWorkBuddyInjectedBlocks(text: string): string {
  let base = text;
  let stripped = base.replace(WORKBUDDY_INJECTED_BLOCK, "");
  while (stripped !== base) {
    base = stripped;
    stripped = base.replace(WORKBUDDY_INJECTED_BLOCK, "");
  }
  return base;
}

export function readWorkBuddyThreadNames(configDir: string): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  for (const session of readSqliteWorkBuddySessions(configDir)) {
    const id = session.sessionId.trim();
    const title = session.title?.trim();
    if (id.length > 0 && title && title.length > 0) {
      names.set(id, title);
    }
  }
  return names;
}

function recordModel(record: WorkBuddyScannerRecordLike): string | undefined {
  return (
    asNonEmptyString(record.message?.model) ??
    asNonEmptyString(record.providerData?.model) ??
    asNonEmptyString(record.model)
  );
}

export function extractWorkBuddySessionMeta(
  records: ReadonlyArray<WorkBuddyScannerRecordLike>,
  fallbackSessionId: string,
): {
  readonly sessionId: string;
  readonly title: string | null;
  readonly model: string | null;
} {
  const sessionId =
    records.find((record) => asNonEmptyString(record.sessionId))?.sessionId?.trim() ||
    records
      .find((record) => record.type === "session-meta" && asNonEmptyString(record.id))
      ?.id?.trim() ||
    fallbackSessionId;
  const title =
    records.findLast((record) => asNonEmptyString(record.customTitle))?.customTitle?.trim() ||
    records.findLast((record) => asNonEmptyString(record.title))?.title?.trim() ||
    records.findLast((record) => asNonEmptyString(record.aiTitle))?.aiTitle?.trim() ||
    null;
  let model: string | null = null;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const candidate = recordModel(records[index]!);
    if (candidate) {
      model = candidate;
      break;
    }
  }
  return { sessionId, title, model };
}

export function isWorkBuddyRetainedRecord<Content>(
  record: WorkBuddyScannerRecordLike<Content>,
  helpers: {
    readonly isHiddenClaude: boolean;
    readonly hasClaudeVisibleText: boolean;
    readonly extractText: (content: Content | undefined) => string;
    readonly hasCwd: boolean;
  },
): boolean {
  if (helpers.isHiddenClaude) return false;
  if (record.type === "session-meta") return true;
  if (record.type === "user" || record.type === "assistant") {
    return helpers.hasClaudeVisibleText;
  }
  if (record.type === "message") {
    const role = record.role ?? record.message?.role;
    return (
      (role === "user" || role === "assistant") &&
      helpers.extractText(record.content ?? record.message?.content).length > 0
    );
  }
  return helpers.hasCwd;
}

export function extractWorkBuddyScannerMessage<Content>(
  record: WorkBuddyScannerRecordLike<Content>,
  helpers: {
    readonly isHiddenClaude: boolean;
    readonly claudeVisibleText: () => { readonly text: string; readonly titleText: string };
    readonly extractText: (content: Content | undefined) => string;
  },
):
  | {
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly titleText?: string;
      readonly model?: string;
    }
  | { readonly modelOnly: string }
  | null {
  if (helpers.isHiddenClaude) return null;
  if (record.type === "session-meta") {
    const model = asNonEmptyString(record.model);
    return model ? { modelOnly: model } : null;
  }
  if (record.type === "user" || record.type === "assistant") {
    const { text, titleText } = helpers.claudeVisibleText();
    if (text.length === 0) return null;
    const model = recordModel(record);
    return {
      role: record.type,
      text,
      titleText,
      ...(model ? { model } : {}),
    };
  }
  if (record.type === "message") {
    const role = record.role ?? record.message?.role;
    if (role !== "user" && role !== "assistant") return null;
    const text = helpers.extractText(record.content ?? record.message?.content);
    if (text.length === 0) return null;
    const model = recordModel(record);
    return {
      role,
      text,
      ...(model ? { model } : {}),
    };
  }
  return null;
}
