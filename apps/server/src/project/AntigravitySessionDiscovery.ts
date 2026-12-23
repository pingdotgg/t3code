import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { readAntigravityConversationWorkspacePaths } from "../provider/acp/AntigravitySessionFiles.ts";
import { ANTIGRAVITY_SESSION_ID_PATTERN } from "../provider/acp/AntigravitySessionImport.ts";

const ANTIGRAVITY_STORES = [
  "antigravity",
  "antigravity-ide",
  "antigravity-acp",
  "antigravity-cli",
] as const;

const MAX_PROJECT_CONFIG_FILES = 512;
const MAX_PROJECT_CONFIG_BYTES = 256 * 1024;
const MAX_CLI_HISTORY_BYTES = 1024 * 1024;

class AntigravitySummaryReadError extends Schema.TaggedError<AntigravitySummaryReadError>()(
  "AntigravitySummaryReadError",
  {
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not read Antigravity conversation summaries from ${this.databasePath}.`;
  }
}

const AntigravitySummaryRow = Schema.Struct({
  conversation_id: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  workspace_uris: Schema.optional(Schema.NullOr(Schema.String)),
  project_id: Schema.optional(Schema.NullOr(Schema.String)),
  parent_conversation_id: Schema.optional(Schema.NullOr(Schema.String)),
  last_modified_time: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
});

const AntigravityParentRow = Schema.Struct({
  conversation_id: Schema.String,
  parent_id: Schema.String,
});

const AntigravityWorkspaceUris = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

const AntigravityCliHistoryEntry = Schema.Struct({
  conversationId: Schema.optional(Schema.String),
  workspace: Schema.optional(Schema.String),
  display: Schema.optional(Schema.String),
});

const AntigravityProjectResource = Schema.Struct({
  gitFolder: Schema.optional(
    Schema.Struct({
      folderUri: Schema.optional(Schema.String),
    }),
  ),
  folder: Schema.optional(
    Schema.Struct({
      folderUri: Schema.optional(Schema.String),
    }),
  ),
  folderUri: Schema.optional(Schema.String),
});

const AntigravityProjectConfig = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  projectResources: Schema.optional(
    Schema.Struct({
      resources: Schema.optional(Schema.Array(AntigravityProjectResource)),
    }),
  ),
});

const decodeAntigravitySummaryRow = Schema.decodeUnknownOption(AntigravitySummaryRow);
const decodeAntigravityParentRow = Schema.decodeUnknownOption(AntigravityParentRow);
const decodeAntigravityWorkspaceUrisJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityWorkspaceUris),
);
const decodeAntigravityCliHistoryLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityCliHistoryEntry),
);
const decodeAntigravityProjectConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityProjectConfig),
);

export interface AntigravityDiscoveredTranscript {
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly stats: FileSystem.File.Info;
  readonly providerInstanceId: ProviderInstanceId;
  readonly homePath: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly nativeStateSourceFilePaths: ReadonlyArray<string>;
  readonly childConversationIds?: ReadonlyArray<string> | undefined;
  readonly title?: string | undefined;
  readonly titleFromSummary?: boolean | undefined;
}

export interface AntigravityDiscoveryResult {
  readonly transcripts: ReadonlyArray<AntigravityDiscoveredTranscript>;
  readonly truncated: boolean;
  readonly operationsUsed: number;
}

/** Converts a `file://` URI (macOS, Linux, or Windows) into a local path, or returns null. */
export function parseAntigravityFileUriPath(uri: string): string | null {
  const normalized = uri.trim();
  if (!normalized.toLowerCase().startsWith("file://")) return null;
  try {
    return NodeURL.fileURLToPath(normalized);
  } catch {
    return null;
  }
}

function parseWorkspaceUrisField(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const decoded = decodeAntigravityWorkspaceUrisJson(trimmed);
  if (Option.isSome(decoded)) {
    const values = Array.isArray(decoded.value) ? decoded.value : [decoded.value];
    for (const uri of values) {
      const parsed = parseAntigravityFileUriPath(uri);
      if (parsed !== null) return parsed;
    }
    return null;
  }
  return parseAntigravityFileUriPath(trimmed);
}

function readSummaryDatabase(
  dbPath: string,
  rowLimit: number,
): {
  readonly rows: ReadonlyArray<unknown>;
  readonly parentRows: ReadonlyArray<unknown>;
} {
  const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    const columns = new Set(
      database
        .prepare("PRAGMA table_info(conversation_summaries)")
        .all()
        .flatMap((row) =>
          row !== null && typeof row === "object" && "name" in row && typeof row.name === "string"
            ? [row.name]
            : [],
        ),
    );
    if (!columns.has("conversation_id")) {
      return { rows: [], parentRows: [] };
    }
    const selectColumns = [
      "conversation_id",
      columns.has("title") ? "title" : "NULL AS title",
      columns.has("workspace_uris") ? "workspace_uris" : "NULL AS workspace_uris",
      columns.has("project_id") ? "project_id" : "NULL AS project_id",
      columns.has("parent_conversation_id")
        ? "parent_conversation_id"
        : "NULL AS parent_conversation_id",
      columns.has("last_modified_time") ? "last_modified_time" : "NULL AS last_modified_time",
    ];
    const rows = database
      .prepare(
        `SELECT ${selectColumns.join(", ")} FROM conversation_summaries ORDER BY rowid DESC LIMIT ?`,
      )
      .all(rowLimit + 1);
    const hasParentsTable =
      database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents' LIMIT 1",
        )
        .get() !== undefined;
    const parentRows = hasParentsTable
      ? database
          .prepare("SELECT conversation_id, parent_id FROM conversation_parents LIMIT ?")
          .all(rowLimit + 1)
      : [];
    return { rows, parentRows };
  } finally {
    database.close();
  }
}

const isCanonicalPath = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.realPath(target).pipe(
    Effect.map(
      (realPath) =>
        normalizeProjectPathForComparison(realPath) ===
        normalizeProjectPathForComparison(path.resolve(target)),
    ),
    Effect.orElseSucceed(() => false),
  );
});

const statOption = Effect.fnUntraced(function* (target: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(target).pipe(Effect.asSome, Effect.orElseSucceed(Option.none));
});

/**
 * Loads `~/.gemini/config/projects/*.json` to map Antigravity `project_id`s to their configured
 * local workspace folders (when a conversation summary omits `workspace_uris`).
 */
const readAntigravityProjectWorkspaces = Effect.fnUntraced(function* (canonicalHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectsDir = path.join(canonicalHome, "config", "projects");
  const projectsById = new Map<string, ReadonlyArray<string>>();
  const dirStats = yield* statOption(projectsDir);
  if (
    Option.isNone(dirStats) ||
    dirStats.value.type !== "Directory" ||
    !(yield* isCanonicalPath(projectsDir))
  ) {
    return projectsById;
  }
  const entries = yield* fs
    .readDirectoryEntries(projectsDir)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FileSystem.DirectoryEntry>));
  let count = 0;
  for (const entry of entries) {
    if (count >= MAX_PROJECT_CONFIG_FILES) break;
    if (entry.type !== "File" || !entry.name.endsWith(".json")) continue;
    count += 1;
    const filePath = path.join(projectsDir, entry.name);
    if (!(yield* isCanonicalPath(filePath))) continue;
    const info = yield* statOption(filePath);
    if (
      Option.isNone(info) ||
      info.value.type !== "File" ||
      Number(info.value.size) > MAX_PROJECT_CONFIG_BYTES
    ) {
      continue;
    }
    const content = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    const decoded = decodeAntigravityProjectConfig(content);
    if (Option.isNone(decoded)) continue;
    const projectId = decoded.value.id?.trim() || path.basename(entry.name, ".json");
    const workspaces: Array<string> = [];
    for (const resource of decoded.value.projectResources?.resources ?? []) {
      const uri = resource.gitFolder?.folderUri ?? resource.folder?.folderUri ?? resource.folderUri;
      if (uri === undefined) continue;
      const parsed = parseAntigravityFileUriPath(uri);
      if (parsed !== null) workspaces.push(parsed);
    }
    if (workspaces.length > 0) {
      projectsById.set(projectId, workspaces);
    }
  }
  return projectsById;
});

const resolveTranscriptFile = Effect.fnUntraced(function* (
  storeDir: string,
  conversationId: string,
) {
  const path = yield* Path.Path;
  const logsDir = path.join(storeDir, "brain", conversationId, ".system_generated", "logs");
  for (const fileName of ["transcript_full.jsonl", "transcript.jsonl"] as const) {
    const candidate = path.join(logsDir, fileName);
    const stats = yield* statOption(candidate);
    if (
      Option.isSome(stats) &&
      stats.value.type === "File" &&
      Number(stats.value.size) > 0 &&
      Option.isSome(stats.value.mtime) &&
      (yield* isCanonicalPath(candidate))
    ) {
      return {
        filePath: candidate,
        stats: stats.value,
        mtimeMs: stats.value.mtime.value.getTime(),
      };
    }
  }
  return null;
});

const resolveConversationDbWorkspace = Effect.fnUntraced(function* (
  storeDir: string,
  conversationId: string,
) {
  const path = yield* Path.Path;
  const dbPath = path.join(storeDir, "conversations", `${conversationId}.db`);
  const dbStats = yield* statOption(dbPath);
  if (
    Option.isNone(dbStats) ||
    dbStats.value.type !== "File" ||
    !(yield* isCanonicalPath(dbPath))
  ) {
    return null;
  }
  const paths = readAntigravityConversationWorkspacePaths(dbPath, conversationId);
  return paths?.[0] ?? null;
});

/**
 * Discovers Antigravity transcripts across App (`antigravity`), IDE (`antigravity-ide`),
 * ACP (`antigravity-acp`), and CLI (`antigravity-cli`) stores, resolving workspaces from
 * `conversation_summaries.db`, `~/.gemini/config/projects/*.json`, `conversations/<id>.db`,
 * legacy `antigravity-cli/history.jsonl`, and unindexed `brain/<uuid>/` directories.
 */
export const discoverAntigravityTranscripts = Effect.fn("discoverAntigravityTranscripts")(
  function* (geminiHome: string, providerInstanceId: ProviderInstanceId, operationBudget: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    let operationsRemaining = operationBudget;
    let truncated = false;
    const transcripts: Array<AntigravityDiscoveredTranscript> = [];
    const seenPaths = new Set<string>();
    const childrenByParent = new Map<string, Set<string>>();
    const knownSubagentIds = new Set<string>();

    const recordChildLink = (parentId: string, childId: string) => {
      const normalizedParent = parentId.trim().toLowerCase();
      const normalizedChild = childId.trim();
      if (
        !ANTIGRAVITY_SESSION_ID_PATTERN.test(normalizedParent) ||
        !ANTIGRAVITY_SESSION_ID_PATTERN.test(normalizedChild) ||
        normalizedParent === normalizedChild.toLowerCase()
      ) {
        return;
      }
      knownSubagentIds.add(normalizedChild.toLowerCase());
      const existing = childrenByParent.get(normalizedParent);
      if (existing === undefined) {
        childrenByParent.set(normalizedParent, new Set([normalizedChild]));
      } else {
        existing.add(normalizedChild);
      }
    };

    const canonicalHome = yield* fs.realPath(geminiHome).pipe(Effect.option);
    if (Option.isNone(canonicalHome)) {
      return {
        transcripts,
        truncated,
        operationsUsed: 0,
      } satisfies AntigravityDiscoveryResult;
    }

    const projectWorkspaces = yield* readAntigravityProjectWorkspaces(canonicalHome.value);

    const addTranscript = Effect.fnUntraced(function* (input: {
      readonly storeDir: string;
      readonly conversationId: string;
      readonly cwd: string;
      readonly title: string | undefined;
      readonly titleFromSummary: boolean;
    }) {
      if (!ANTIGRAVITY_SESSION_ID_PATTERN.test(input.conversationId)) return;
      if (operationsRemaining < 4) {
        truncated = true;
        return;
      }
      operationsRemaining -= 4;
      const found = yield* resolveTranscriptFile(input.storeDir, input.conversationId);
      if (found === null || seenPaths.has(found.filePath)) return;
      seenPaths.add(found.filePath);
      transcripts.push({
        filePath: found.filePath,
        mtimeMs: found.mtimeMs,
        stats: found.stats,
        providerInstanceId,
        homePath: canonicalHome.value,
        cwd: input.cwd,
        sessionId: input.conversationId.toLowerCase(),
        nativeSessionId: input.conversationId,
        nativeStateSourceFilePaths: [found.filePath],
        ...(input.title ? { title: input.title, titleFromSummary: input.titleFromSummary } : {}),
      });
    });

    const summaryIdsByStore = new Map<string, Set<string>>();

    for (const storeName of ANTIGRAVITY_STORES) {
      const storeDir = path.join(canonicalHome.value, storeName);
      const dbPath = path.join(storeDir, "conversation_summaries.db");
      const dbStats = yield* statOption(dbPath);
      const seenInStore = new Set<string>();
      summaryIdsByStore.set(storeName, seenInStore);
      if (
        Option.isNone(dbStats) ||
        dbStats.value.type !== "File" ||
        !(yield* isCanonicalPath(dbPath))
      ) {
        continue;
      }
      const rowLimit = Math.max(operationsRemaining, 0);
      const { rows, parentRows } = yield* Effect.try({
        try: () => readSummaryDatabase(dbPath, rowLimit),
        catch: (cause) => new AntigravitySummaryReadError({ databasePath: dbPath, cause }),
      }).pipe(
        Effect.catch((cause) => {
          truncated = true;
          return Effect.logWarning("Could not read Antigravity conversation summaries", {
            databasePath: dbPath,
            cause,
          }).pipe(
            Effect.as({
              rows: [] as ReadonlyArray<unknown>,
              parentRows: [] as ReadonlyArray<unknown>,
            }),
          );
        }),
      );

      for (const rawParent of parentRows) {
        const decodedParent = decodeAntigravityParentRow(rawParent);
        if (Option.isSome(decodedParent)) {
          recordChildLink(decodedParent.value.parent_id, decodedParent.value.conversation_id);
        }
      }

      if (rows.length > rowLimit) truncated = true;
      for (const rawRow of rows) {
        if (operationsRemaining <= 0) {
          truncated = true;
          break;
        }
        const decodedRow = decodeAntigravitySummaryRow(rawRow);
        if (Option.isNone(decodedRow)) continue;
        const row = decodedRow.value;
        const conversationId = row.conversation_id?.trim() ?? "";
        if (conversationId.length === 0) continue;
        seenInStore.add(conversationId.toLowerCase());

        const parentId = row.parent_conversation_id?.trim() ?? "";
        if (parentId.length > 0) {
          recordChildLink(parentId, conversationId);
          continue;
        }
        if (knownSubagentIds.has(conversationId.toLowerCase())) continue;

        let cwd = parseWorkspaceUrisField(row.workspace_uris);
        if (cwd === null && row.project_id?.trim()) {
          cwd = projectWorkspaces.get(row.project_id.trim())?.[0] ?? null;
        }
        if (cwd === null) {
          if (operationsRemaining <= 0) {
            truncated = true;
            break;
          }
          operationsRemaining -= 1;
          cwd = yield* resolveConversationDbWorkspace(storeDir, conversationId);
        }
        if (cwd === null) continue;

        const title =
          typeof row.title === "string" && row.title.trim().length > 0
            ? row.title.trim()
            : undefined;
        yield* addTranscript({
          storeDir,
          conversationId,
          cwd,
          title,
          titleFromSummary: title !== undefined,
        });
      }
    }

    // Legacy CLI history fallback (older Antigravity CLI versions wrote history.jsonl).
    const cliDir = path.join(canonicalHome.value, "antigravity-cli");
    const historyPath = path.join(cliDir, "history.jsonl");
    const historyStats = yield* statOption(historyPath);
    if (
      Option.isSome(historyStats) &&
      historyStats.value.type === "File" &&
      (yield* isCanonicalPath(historyPath))
    ) {
      if (operationsRemaining <= 0) {
        if (Number(historyStats.value.size) > 0) truncated = true;
      } else {
        const contents = yield* Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fs.open(historyPath, { flag: "r" });
            const size = Number((yield* file.stat).size);
            const start = Math.max(0, size - MAX_CLI_HISTORY_BYTES - 1);
            if (start > 0) truncated = true;
            yield* file.seek(BigInt(start), "start");
            const bytes = yield* file.readAlloc(size - start);
            const text = Option.match(bytes, {
              onNone: () => "",
              onSome: (value) => new TextDecoder().decode(value),
            });
            if (start === 0) return text;
            const newline = text.indexOf("\n");
            return newline === -1 ? "" : text.slice(newline + 1);
          }),
        ).pipe(Effect.orElseSucceed(() => ""));

        const cliConversations = new Map<
          string,
          { conversationId: string; cwd: string; title: string | undefined }
        >();
        for (const line of contents.split("\n")) {
          if (line.trim().length === 0) continue;
          const entry = decodeAntigravityCliHistoryLine(line);
          if (Option.isNone(entry)) continue;
          const conversationId = entry.value.conversationId?.trim() ?? "";
          if (!ANTIGRAVITY_SESSION_ID_PATTERN.test(conversationId)) continue;
          const workspace = entry.value.workspace?.trim() ?? "";
          const cwd =
            parseAntigravityFileUriPath(workspace) ??
            (workspace.toLowerCase().startsWith("file://") ? "" : workspace);
          const title = entry.value.display?.trim()
            ? graphemePrefix(entry.value.display.trim().split("\n", 1)[0] ?? "", 100)
            : undefined;
          const key = conversationId.toLowerCase();
          const existing = cliConversations.get(key);
          const effectiveCwd = cwd.length > 0 ? cwd : (existing?.cwd ?? "");
          if (effectiveCwd.length === 0) continue;
          if (existing === undefined) {
            cliConversations.set(key, { conversationId, cwd: effectiveCwd, title });
          } else {
            cliConversations.delete(key);
            cliConversations.set(key, {
              conversationId: existing.conversationId,
              cwd: effectiveCwd,
              title: existing.title ?? title,
            });
          }
        }
        for (const meta of Array.from(cliConversations.values()).reverse()) {
          if (knownSubagentIds.has(meta.conversationId.toLowerCase())) continue;
          yield* addTranscript({
            storeDir: cliDir,
            conversationId: meta.conversationId,
            cwd: meta.cwd,
            title: meta.title,
            titleFromSummary: false,
          });
        }
      }
    }

    // Discover unindexed conversations present in brain/<uuid>/ + conversations/<uuid>.db.
    for (const storeName of ANTIGRAVITY_STORES) {
      if (operationsRemaining <= 0) break;
      const storeDir = path.join(canonicalHome.value, storeName);
      const brainDir = path.join(storeDir, "brain");
      const brainStats = yield* statOption(brainDir);
      if (
        Option.isNone(brainStats) ||
        brainStats.value.type !== "Directory" ||
        !(yield* isCanonicalPath(brainDir))
      ) {
        continue;
      }
      const entries = yield* fs
        .readDirectoryEntries(brainDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FileSystem.DirectoryEntry>));
      const seenInSummary = summaryIdsByStore.get(storeName) ?? new Set<string>();
      for (const entry of entries) {
        if (entry.type !== "Directory" || !ANTIGRAVITY_SESSION_ID_PATTERN.test(entry.name)) {
          continue;
        }
        const key = entry.name.toLowerCase();
        if (seenInSummary.has(key) || knownSubagentIds.has(key)) continue;
        if (operationsRemaining <= 1) {
          truncated = true;
          break;
        }
        operationsRemaining -= 1;
        const cwd = yield* resolveConversationDbWorkspace(storeDir, entry.name);
        if (cwd === null) continue;
        yield* addTranscript({
          storeDir,
          conversationId: entry.name,
          cwd,
          title: undefined,
          titleFromSummary: false,
        });
      }
    }

    // Deduplicate across stores by lowercase UUID, preferring the newest non-empty transcript.
    const byConversationId = new Map<string, AntigravityDiscoveredTranscript>();
    for (const transcript of transcripts) {
      const key = transcript.sessionId;
      if (knownSubagentIds.has(key)) continue;
      const existing = byConversationId.get(key);
      const children = childrenByParent.get(key);
      const childConversationIds =
        children !== undefined && children.size > 0 ? Array.from(children) : undefined;
      if (existing === undefined) {
        byConversationId.set(key, {
          ...transcript,
          ...(childConversationIds !== undefined ? { childConversationIds } : {}),
        });
        continue;
      }
      const existingSize = Number(existing.stats.size);
      const nextSize = Number(transcript.stats.size);
      const transcriptWins =
        (existingSize === 0 && nextSize > 0) ||
        (existingSize > 0 && nextSize > 0 && transcript.mtimeMs > existing.mtimeMs);
      const winner = transcriptWins ? transcript : existing;
      const loser = transcriptWins ? existing : transcript;
      const summaryTitle =
        (winner.titleFromSummary ? winner.title : undefined) ??
        (loser.titleFromSummary ? loser.title : undefined);
      const title = summaryTitle ?? winner.title ?? loser.title;
      const nativeStateSourceFilePaths = Array.from(
        new Set([...winner.nativeStateSourceFilePaths, ...loser.nativeStateSourceFilePaths]),
      );
      byConversationId.set(key, {
        ...winner,
        ...(title !== undefined ? { title } : {}),
        ...(summaryTitle !== undefined ? { titleFromSummary: true } : {}),
        nativeStateSourceFilePaths,
        ...(childConversationIds !== undefined ? { childConversationIds } : {}),
      });
    }

    return {
      transcripts: Array.from(byConversationId.values()),
      truncated,
      operationsUsed: operationBudget - operationsRemaining,
    } satisfies AntigravityDiscoveryResult;
  },
);
