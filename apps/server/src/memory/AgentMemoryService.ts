import {
  type AgentMemoryEntry,
  type AgentMemoryKind,
  AgentMemoryTrust,
  AgentProfileId,
  type IsoDateTime,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_BRIEF_MAX_CHARS = 3_500;
const BRIEF_HEADER = "## Agent Memory Brief\n";
const MAX_FTS_TOKENS = 16;
const MAX_TITLE_CHARS = 200;
const MAX_BODY_CHARS = 8_000;

const SECRET_PATTERNS: ReadonlyArray<{
  readonly name: string;
  readonly regex: RegExp;
}> = [
  {
    name: "api_secret_key",
    regex: /\b(?:sk|rk)[-_](?:live[-_]|test[-_]|proj[-_]|ant[-_])?[A-Za-z0-9_-]{16,}\b/,
  },
  {
    name: "github_token",
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    name: "slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    name: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/,
  },
  {
    name: "gitlab_pat",
    regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  },
  {
    name: "npm_token",
    regex: /\bnpm_[A-Za-z0-9]{20,}\b/,
  },
  {
    name: "linear_hf_pypi_token",
    regex: /\b(?:lin_api_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/,
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    name: "uri_with_password",
    regex:
      /\b(?:https?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^:\s/]+:[^@\s]+@/i,
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  },
  {
    name: "bearer_token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
  },
  {
    name: "private_key_pem",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/,
  },
];

export interface AgentMemoryServiceOptions {
  readonly mirrorDir?: string;
}

export interface WriteAgentMemoryEntryInput {
  readonly agentProfileId?: AgentProfileId | null;
  readonly projectId?: ProjectId | null;
  readonly kind: AgentMemoryKind;
  readonly trust: AgentMemoryTrust;
  readonly title: string;
  readonly body: string;
  readonly sourceThreadId?: ThreadId | null;
  readonly sourceRunId?: string | null;
  readonly sharedScope?: boolean;
  readonly createdAt?: IsoDateTime;
}

export interface SearchAgentMemoryInput {
  readonly query: string;
  readonly agentProfileId?: AgentProfileId | null;
  readonly projectId?: ProjectId | null;
  readonly includeRetracted?: boolean;
  readonly limit?: number;
}

export interface RetractAgentMemoryScopeGuard {
  readonly forbidOwnerRetract?: boolean;
  readonly forbidOwnerRestore?: boolean;
  readonly agentProfileId?: AgentProfileId | null;
  readonly sourceThreadId?: ThreadId | null;
}

export interface BuildTurnBriefInput {
  readonly query?: string;
  readonly agentProfileId?: AgentProfileId | null;
  readonly projectId?: ProjectId | null;
  readonly maxChars?: number;
}

export class AgentMemoryUntrustedWriteError extends Schema.TaggedError<AgentMemoryUntrustedWriteError>()(
  "AgentMemoryUntrustedWriteError",
  {
    trust: AgentMemoryTrust,
    agentProfileId: Schema.NullOr(AgentProfileId),
    projectId: Schema.NullOr(ProjectId),
  },
) {
  override get message(): string {
    return "Untrusted memory writes are forbidden in shared scopes.";
  }
}

export class AgentMemorySecretRejectedError extends Schema.TaggedError<AgentMemorySecretRejectedError>()(
  "AgentMemorySecretRejectedError",
  {
    field: Schema.Literals(["title", "body"]),
    patternName: Schema.String,
  },
) {
  override get message(): string {
    return `Memory ${this.field} rejected because it matches secret pattern ${this.patternName}.`;
  }
}

export class AgentMemoryInvalidInputError extends Schema.TaggedError<AgentMemoryInvalidInputError>()(
  "AgentMemoryInvalidInputError",
  {
    field: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid memory entry input for field ${this.field}.`;
  }
}

export class AgentMemoryNotFoundError extends Schema.TaggedError<AgentMemoryNotFoundError>()(
  "AgentMemoryNotFoundError",
  {
    entryId: Schema.String,
  },
) {
  override get message(): string {
    return `Memory entry ${this.entryId} was not found.`;
  }
}

const isAgentMemoryNotFoundError = Schema.is(AgentMemoryNotFoundError);
const isUntrustedError = Schema.is(AgentMemoryUntrustedWriteError);
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export class AgentMemoryStorageError extends Schema.TaggedError<AgentMemoryStorageError>()(
  "AgentMemoryStorageError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Agent memory storage failure during ${this.operation}.`;
  }
}

export type AgentMemoryWriteError =
  | AgentMemoryUntrustedWriteError
  | AgentMemorySecretRejectedError
  | AgentMemoryInvalidInputError
  | AgentMemoryStorageError;

export class AgentMemoryService extends Context.Service<
  AgentMemoryService,
  {
    readonly writeEntry: (
      input: WriteAgentMemoryEntryInput,
    ) => Effect.Effect<AgentMemoryEntry, AgentMemoryWriteError>;
    readonly searchEntries: (
      input: SearchAgentMemoryInput,
    ) => Effect.Effect<ReadonlyArray<AgentMemoryEntry>, AgentMemoryStorageError>;
    readonly buildTurnBrief: (
      input: BuildTurnBriefInput,
    ) => Effect.Effect<string, AgentMemoryStorageError>;
    readonly retractEntry: (
      entryId: string,
      guard?: RetractAgentMemoryScopeGuard,
    ) => Effect.Effect<
      AgentMemoryEntry,
      AgentMemoryNotFoundError | AgentMemoryUntrustedWriteError | AgentMemoryStorageError
    >;
    readonly restoreEntry: (
      entryId: string,
      guard?: RetractAgentMemoryScopeGuard,
    ) => Effect.Effect<
      AgentMemoryEntry,
      AgentMemoryNotFoundError | AgentMemoryUntrustedWriteError | AgentMemoryStorageError
    >;
  }
>()("t3/memory/AgentMemoryService") {}

interface MemoryEntryRow {
  readonly entry_id: string;
  readonly agent_profile_id: string | null;
  readonly project_id: string | null;
  readonly kind: AgentMemoryKind;
  readonly trust: AgentMemoryTrust;
  readonly title: string;
  readonly body: string;
  readonly source_thread_id: string | null;
  readonly source_run_id: string | null;
  readonly created_at: string;
  readonly retracted_at: string | null;
  readonly superseded_by: string | null;
}

function rowToEntry(row: MemoryEntryRow): AgentMemoryEntry {
  return {
    entryId: row.entry_id,
    agentProfileId:
      row.agent_profile_id === null ? null : AgentProfileId.make(row.agent_profile_id),
    projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
    kind: row.kind,
    trust: row.trust,
    title: row.title,
    body: row.body,
    sourceThreadId: row.source_thread_id === null ? null : ThreadId.make(row.source_thread_id),
    sourceRunId: row.source_run_id,
    createdAt: row.created_at,
    retractedAt: row.retracted_at,
    supersededBy: row.superseded_by,
  };
}

export function detectSecretPattern(value: string): string | null {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(value)) {
      return pattern.name;
    }
  }
  return null;
}

function extractSearchTokens(raw: string): ReadonlyArray<string> {
  const matches = raw.match(/[\p{L}\p{N}_]+/gu);
  if (matches === null || matches.length === 0) return [];
  const tokens: Array<string> = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
    if (tokens.length >= MAX_FTS_TOKENS) break;
  }
  return tokens;
}

function clampSearchLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  const truncated = Math.trunc(raw);
  if (truncated <= 0) return 0;
  return Math.min(truncated, MAX_SEARCH_LIMIT);
}

// Quoting extracted word tokens neutralizes FTS5 syntax operators, quotes, column filters, and wildcards.
function sanitizeFts5Query(raw: string): string | null {
  const tokens = extractSearchTokens(raw);
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");
}

function formatYamlValue(value: string | null): string {
  return value === null ? "null" : encodeJsonString(value);
}

function renderMirrorMarkdown(entry: AgentMemoryEntry): string {
  const lines = [
    "---",
    `entryId: ${formatYamlValue(entry.entryId)}`,
    `agentProfileId: ${formatYamlValue(entry.agentProfileId)}`,
    `projectId: ${formatYamlValue(entry.projectId)}`,
    `kind: ${formatYamlValue(entry.kind)}`,
    `trust: ${formatYamlValue(entry.trust)}`,
    `title: ${formatYamlValue(entry.title)}`,
    `sourceThreadId: ${formatYamlValue(entry.sourceThreadId)}`,
    `sourceRunId: ${formatYamlValue(entry.sourceRunId)}`,
    `createdAt: ${formatYamlValue(entry.createdAt)}`,
    `retractedAt: ${formatYamlValue(entry.retractedAt)}`,
    `supersededBy: ${formatYamlValue(entry.supersededBy)}`,
    "---",
    "",
    `# ${entry.title}`,
    "",
    entry.body,
    "",
  ];
  return lines.join("\n");
}

function mirrorFilePath(pathService: Path.Path, mirrorDir: string, entryId: string): string {
  const safeId = entryId.replaceAll(/[^A-Za-z0-9._-]/g, "_");
  const resolvedDir = pathService.resolve(mirrorDir);
  const resolvedFile = pathService.resolve(resolvedDir, `${safeId}.md`);
  if (!resolvedFile.startsWith(`${resolvedDir}${pathService.sep}`)) {
    throw new Error("Resolved mirror path escaped configured directory");
  }
  return resolvedFile;
}

function formatBriefLine(entry: AgentMemoryEntry): string {
  const compactBody = entry.body.replaceAll(/\s+/g, " ").trim();
  return `- [${entry.trust}/${entry.kind}] ${entry.title}: ${compactBody}\n`;
}

function assembleTurnBrief(entries: ReadonlyArray<AgentMemoryEntry>, maxChars: number): string {
  if (entries.length === 0 || maxChars <= 0) return "";
  if (maxChars <= BRIEF_HEADER.length) {
    return BRIEF_HEADER.slice(0, maxChars);
  }

  let output = BRIEF_HEADER;
  for (const entry of entries) {
    const line = formatBriefLine(entry);
    const remaining = maxChars - output.length;
    if (remaining <= 0) break;

    if (line.length <= remaining) {
      output += line;
      continue;
    }

    // Truncate only when at least a minimal entry snippet fits, or if no entry was emitted yet.
    if (output.length === BRIEF_HEADER.length || remaining >= 24) {
      const clipped = `${line.slice(0, Math.max(0, remaining - 2)).trimEnd()}…\n`;
      if (output.length + clipped.length <= maxChars) {
        output += clipped;
      } else if (output.length === BRIEF_HEADER.length) {
        output += line.slice(0, remaining);
      }
    }
    break;
  }

  return output.length > maxChars ? output.slice(0, maxChars) : output;
}

const make = Effect.fn("AgentMemoryService.make")(function* (options?: AgentMemoryServiceOptions) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const maybeFs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const maybePath = yield* Effect.serviceOption(Path.Path);
  const mirrorDir = options?.mirrorDir;

  const syncMirrorFile = (entry: AgentMemoryEntry, operation: string) => {
    if (mirrorDir === undefined || Option.isNone(maybeFs) || Option.isNone(maybePath)) {
      return Effect.void;
    }
    const fs = maybeFs.value;
    const pathService = maybePath.value;
    return Effect.gen(function* () {
      yield* fs.makeDirectory(mirrorDir, { recursive: true });
      const target = mirrorFilePath(pathService, mirrorDir, entry.entryId);
      yield* fs.writeFileString(target, renderMirrorMarkdown(entry));
    }).pipe(
      // The note is already saved; failing here would make callers retry and store it twice.
      Effect.catch((cause) =>
        Effect.logWarning("Could not update the memory mirror file.", {
          operation,
          entryId: entry.entryId,
          cause,
        }),
      ),
    );
  };

  const queryScopedRows = Effect.fnUntraced(function* (params: {
    readonly agentProfileId?: AgentProfileId | null;
    readonly projectId?: ProjectId | null;
    readonly trust?: AgentMemoryTrust;
    readonly limit: number;
    readonly operation: string;
  }) {
    const profileMode =
      params.agentProfileId === undefined
        ? "any"
        : params.agentProfileId === null
          ? "null"
          : "match";
    const projectMode =
      params.projectId === undefined ? "any" : params.projectId === null ? "null" : "match";
    const trustFilter = params.trust ?? null;

    const rows = yield* sql<MemoryEntryRow>`
        SELECT
          entry_id,
          agent_profile_id,
          project_id,
          kind,
          trust,
          title,
          body,
          source_thread_id,
          source_run_id,
          created_at,
          retracted_at,
          superseded_by
        FROM agent_memory_entries
        WHERE retracted_at IS NULL
          AND superseded_by IS NULL
          AND (${trustFilter} IS NULL OR trust = ${trustFilter})
          AND (
            (${profileMode} = 'any' AND (trust != 'untrusted' OR agent_profile_id IS NULL))
            OR (${profileMode} = 'null' AND agent_profile_id IS NULL)
            OR (${profileMode} = 'match' AND (agent_profile_id IS NULL OR agent_profile_id = ${params.agentProfileId ?? null}))
          )
          AND (
            ${projectMode} = 'any'
            OR (${projectMode} = 'null' AND project_id IS NULL)
            OR (${projectMode} = 'match' AND (project_id IS NULL OR project_id = ${params.projectId ?? null}))
          )
        ORDER BY created_at DESC, entry_id ASC
        LIMIT ${params.limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AgentMemoryStorageError({
            operation: params.operation,
            cause,
          }),
      ),
    );
    return rows.map(rowToEntry);
  });

  const writeEntry = Effect.fn("AgentMemoryService.writeEntry")(function* (
    input: WriteAgentMemoryEntryInput,
  ) {
    const agentProfileId = input.agentProfileId ?? null;
    const projectId = input.projectId ?? null;
    // Shared scope fails closed: any project-wide, global, or explicitly shared write blocks untrusted entries.
    const isSharedScope =
      input.sharedScope === true || projectId !== null || agentProfileId === null;

    if (input.trust === "untrusted" && isSharedScope) {
      return yield* new AgentMemoryUntrustedWriteError({
        trust: input.trust,
        agentProfileId,
        projectId,
      });
    }

    const trimmedTitle = input.title.trim();
    if (trimmedTitle.length === 0 || trimmedTitle.length > MAX_TITLE_CHARS) {
      return yield* new AgentMemoryInvalidInputError({ field: "title" });
    }
    if (input.body.length > MAX_BODY_CHARS) {
      return yield* new AgentMemoryInvalidInputError({ field: "body" });
    }

    const titleSecret = detectSecretPattern(trimmedTitle);
    if (titleSecret !== null) {
      return yield* new AgentMemorySecretRejectedError({
        field: "title",
        patternName: titleSecret,
      });
    }
    const bodySecret = detectSecretPattern(input.body);
    if (bodySecret !== null) {
      return yield* new AgentMemorySecretRejectedError({
        field: "body",
        patternName: bodySecret,
      });
    }

    const entryId = `mem_${yield* random.uuidV7()}`;
    const createdAt = input.createdAt ?? DateTime.formatIso(yield* DateTime.now);
    const sourceThreadId = input.sourceThreadId ?? null;
    const sourceRunId = input.sourceRunId ?? null;

    const entry: AgentMemoryEntry = {
      entryId,
      agentProfileId,
      projectId,
      kind: input.kind,
      trust: input.trust,
      title: trimmedTitle,
      body: input.body,
      sourceThreadId,
      sourceRunId,
      createdAt,
      retractedAt: null,
      supersededBy: null,
    };

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
              INSERT INTO agent_memory_entries (
                entry_id,
                agent_profile_id,
                project_id,
                kind,
                trust,
                title,
                body,
                source_thread_id,
                source_run_id,
                created_at,
                retracted_at,
                superseded_by
              ) VALUES (
                ${entry.entryId},
                ${entry.agentProfileId},
                ${entry.projectId},
                ${entry.kind},
                ${entry.trust},
                ${entry.title},
                ${entry.body},
                ${entry.sourceThreadId},
                ${entry.sourceRunId},
                ${entry.createdAt},
                NULL,
                NULL
              )
            `;
          yield* sql`
              INSERT INTO agent_memory_fts (entry_id, title, body)
              VALUES (${entry.entryId}, ${entry.title}, ${entry.body})
            `;
        }),
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new AgentMemoryStorageError({
              operation: "writeEntry",
              cause,
            }),
        ),
      );

    yield* syncMirrorFile(entry, "writeEntry");
    return entry;
  });

  const searchEntries = Effect.fn("AgentMemoryService.searchEntries")(function* (
    input: SearchAgentMemoryInput,
  ) {
    const limit = clampSearchLimit(input.limit);
    if (limit === 0) return [] as ReadonlyArray<AgentMemoryEntry>;

    const profileMode =
      input.agentProfileId === undefined ? "any" : input.agentProfileId === null ? "null" : "match";
    const projectMode =
      input.projectId === undefined ? "any" : input.projectId === null ? "null" : "match";

    if (input.query.trim().length === 0) {
      const includeRetracted = input.includeRetracted === true ? 1 : 0;
      const rows = yield* sql<MemoryEntryRow>`
        SELECT
          e.entry_id,
          e.agent_profile_id,
          e.project_id,
          e.kind,
          e.trust,
          e.title,
          e.body,
          e.source_thread_id,
          e.source_run_id,
          e.created_at,
          e.retracted_at,
          e.superseded_by
        FROM agent_memory_entries AS e
        WHERE e.superseded_by IS NULL
          AND (${includeRetracted} = 1 OR e.retracted_at IS NULL)
          AND (
            (${profileMode} = 'any' AND (e.trust != 'untrusted' OR e.agent_profile_id IS NULL))
            OR (${profileMode} = 'null' AND e.agent_profile_id IS NULL)
            OR (${profileMode} = 'match' AND (e.agent_profile_id IS NULL OR e.agent_profile_id = ${input.agentProfileId ?? null}))
          )
          AND (
            ${projectMode} = 'any'
            OR (${projectMode} = 'null' AND e.project_id IS NULL)
            OR (${projectMode} = 'match' AND (e.project_id IS NULL OR e.project_id = ${input.projectId ?? null}))
          )
        ORDER BY e.created_at DESC, e.entry_id ASC
        LIMIT ${limit}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new AgentMemoryStorageError({
              operation: "searchEntries",
              cause,
            }),
        ),
      );
      return rows.map(rowToEntry);
    }

    const ftsQuery = sanitizeFts5Query(input.query);
    if (ftsQuery === null) return [] as ReadonlyArray<AgentMemoryEntry>;

    if (input.includeRetracted === true) {
      // SQLite LOWER() is ASCII-only (misses Unicode case-folding like "ação"/"AÇÃO" and
      // "kestrel"/"Kestrel"); keyset-paginate bounded batches so every query matches with
      // full JS Unicode toLowerCase() without materializing the entire table.
      const searchTokens = extractSearchTokens(input.query).map((token) => token.toLowerCase());
      const batchSize = 200;
      const matched: Array<AgentMemoryEntry> = [];
      let cursorCreatedAt: string | null = null;
      let cursorEntryId: string | null = null;
      while (matched.length < limit) {
        const page: ReadonlyArray<MemoryEntryRow> = yield* sql<MemoryEntryRow>`
          SELECT
            e.entry_id,
            e.agent_profile_id,
            e.project_id,
            e.kind,
            e.trust,
            e.title,
            e.body,
            e.source_thread_id,
            e.source_run_id,
            e.created_at,
            e.retracted_at,
            e.superseded_by
          FROM agent_memory_entries AS e
          WHERE e.superseded_by IS NULL
            AND (
              (${profileMode} = 'any' AND (e.trust != 'untrusted' OR e.agent_profile_id IS NULL))
              OR (${profileMode} = 'null' AND e.agent_profile_id IS NULL)
              OR (${profileMode} = 'match' AND (e.agent_profile_id IS NULL OR e.agent_profile_id = ${input.agentProfileId ?? null}))
            )
            AND (
              ${projectMode} = 'any'
              OR (${projectMode} = 'null' AND e.project_id IS NULL)
              OR (${projectMode} = 'match' AND (e.project_id IS NULL OR e.project_id = ${input.projectId ?? null}))
            )
            AND (
              ${cursorCreatedAt} IS NULL
              OR e.created_at < ${cursorCreatedAt}
              OR (e.created_at = ${cursorCreatedAt} AND e.entry_id > ${cursorEntryId})
            )
          ORDER BY e.created_at DESC, e.entry_id ASC
          LIMIT ${batchSize}
        `.pipe(
          Effect.mapError(
            (cause) =>
              new AgentMemoryStorageError({
                operation: "searchEntries",
                cause,
              }),
          ),
        );
        if (page.length === 0) break;
        for (const row of page) {
          const titleLower = row.title.toLowerCase();
          const bodyLower = row.body.toLowerCase();
          if (searchTokens.some((tok) => titleLower.includes(tok) || bodyLower.includes(tok))) {
            matched.push(rowToEntry(row));
            if (matched.length >= limit) break;
          }
        }
        if (page.length < batchSize) break;
        const last: MemoryEntryRow = page[page.length - 1]!;
        cursorCreatedAt = last.created_at;
        cursorEntryId = last.entry_id;
      }
      return matched;
    }

    const rows = yield* sql<MemoryEntryRow>`
        SELECT
          e.entry_id,
          e.agent_profile_id,
          e.project_id,
          e.kind,
          e.trust,
          e.title,
          e.body,
          e.source_thread_id,
          e.source_run_id,
          e.created_at,
          e.retracted_at,
          e.superseded_by
        FROM agent_memory_fts AS fts
        INNER JOIN agent_memory_entries AS e
          ON e.entry_id = fts.entry_id
        WHERE agent_memory_fts MATCH ${ftsQuery}
          AND e.retracted_at IS NULL
          AND e.superseded_by IS NULL
          AND (
            (${profileMode} = 'any' AND (e.trust != 'untrusted' OR e.agent_profile_id IS NULL))
            OR (${profileMode} = 'null' AND e.agent_profile_id IS NULL)
            OR (${profileMode} = 'match' AND (e.agent_profile_id IS NULL OR e.agent_profile_id = ${input.agentProfileId ?? null}))
          )
          AND (
            ${projectMode} = 'any'
            OR (${projectMode} = 'null' AND e.project_id IS NULL)
            OR (${projectMode} = 'match' AND (e.project_id IS NULL OR e.project_id = ${input.projectId ?? null}))
          )
        ORDER BY bm25(agent_memory_fts) ASC, e.created_at DESC, e.entry_id ASC
        LIMIT ${limit}
      `.pipe(
      Effect.mapError(
        (cause) =>
          new AgentMemoryStorageError({
            operation: "searchEntries",
            cause,
          }),
      ),
    );

    return rows.map(rowToEntry);
  });

  const buildTurnBrief = Effect.fn("AgentMemoryService.buildTurnBrief")(function* (
    input: BuildTurnBriefInput,
  ) {
    const maxChars =
      input.maxChars === undefined || !Number.isFinite(input.maxChars)
        ? DEFAULT_BRIEF_MAX_CHARS
        : Math.max(0, Math.trunc(input.maxChars));
    if (maxChars === 0) return "";

    const ownerEntries = yield* queryScopedRows({
      ...(input.agentProfileId !== undefined ? { agentProfileId: input.agentProfileId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      trust: "owner",
      limit: 50,
      operation: "buildTurnBrief.ownerEntries",
    });

    const ftsMatches =
      input.query !== undefined && input.query.trim().length > 0
        ? yield* searchEntries({
            query: input.query,
            ...(input.agentProfileId !== undefined ? { agentProfileId: input.agentProfileId } : {}),
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            limit: 30,
          })
        : [];

    const newestEntries = yield* queryScopedRows({
      ...(input.agentProfileId !== undefined ? { agentProfileId: input.agentProfileId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      limit: 30,
      operation: "buildTurnBrief.newestEntries",
    });

    // Deterministic priority: FTS-matched owner -> remaining owner -> FTS matches -> newest.
    const ordered: Array<AgentMemoryEntry> = [];
    const seen = new Set<string>();
    const pushUnique = (entry: AgentMemoryEntry) => {
      if (seen.has(entry.entryId)) return;
      seen.add(entry.entryId);
      ordered.push(entry);
    };

    for (const entry of ftsMatches) {
      if (entry.trust === "owner") pushUnique(entry);
    }
    for (const entry of ownerEntries) {
      pushUnique(entry);
    }
    for (const entry of ftsMatches) {
      pushUnique(entry);
    }
    for (const entry of newestEntries) {
      pushUnique(entry);
    }

    return assembleTurnBrief(ordered, maxChars);
  });

  const enforceScopeGuard = (
    existing: MemoryEntryRow,
    guard: RetractAgentMemoryScopeGuard | undefined,
    forbidOwner: boolean,
  ): Effect.Effect<void, AgentMemoryUntrustedWriteError> => {
    if (guard === undefined) return Effect.void;
    const existingProfileId =
      existing.agent_profile_id === null ? null : AgentProfileId.make(existing.agent_profile_id);
    const existingProjectId =
      existing.project_id === null ? null : ProjectId.make(existing.project_id);
    if (forbidOwner && existing.trust !== "untrusted") {
      return Effect.fail(
        new AgentMemoryUntrustedWriteError({
          trust: "untrusted",
          agentProfileId: existingProfileId,
          projectId: existingProjectId,
        }),
      );
    }
    if (
      guard.agentProfileId !== undefined &&
      existing.agent_profile_id !== null &&
      existing.agent_profile_id !== guard.agentProfileId
    ) {
      return Effect.fail(
        new AgentMemoryUntrustedWriteError({
          trust: "untrusted",
          agentProfileId: existingProfileId,
          projectId: existingProjectId,
        }),
      );
    }
    if (
      guard.sourceThreadId !== undefined &&
      existing.source_thread_id !== null &&
      existing.source_thread_id !== guard.sourceThreadId
    ) {
      return Effect.fail(
        new AgentMemoryUntrustedWriteError({
          trust: "untrusted",
          agentProfileId: existingProfileId,
          projectId: existingProjectId,
        }),
      );
    }
    return Effect.void;
  };

  const retractEntry = Effect.fn("AgentMemoryService.retractEntry")(function* (
    entryId: string,
    guard?: RetractAgentMemoryScopeGuard,
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);

    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<MemoryEntryRow>`
              SELECT
                entry_id,
                agent_profile_id,
                project_id,
                kind,
                trust,
                title,
                body,
                source_thread_id,
                source_run_id,
                created_at,
                retracted_at,
                superseded_by
              FROM agent_memory_entries
              WHERE entry_id = ${entryId}
            `;
          if (existing === undefined) {
            return yield* new AgentMemoryNotFoundError({ entryId });
          }
          yield* enforceScopeGuard(existing, guard, guard?.forbidOwnerRetract === true);

          const retractedAt = existing.retracted_at ?? now;
          yield* sql`
              UPDATE agent_memory_entries
              SET retracted_at = ${retractedAt}
              WHERE entry_id = ${entryId}
            `;
          yield* sql`
              DELETE FROM agent_memory_fts
              WHERE entry_id = ${entryId}
            `;

          return rowToEntry({ ...existing, retracted_at: retractedAt });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isAgentMemoryNotFoundError(error) || isUntrustedError(error)
            ? error
            : new AgentMemoryStorageError({
                operation: "retractEntry",
                cause: error,
              }),
        ),
      );

    yield* syncMirrorFile(updated, "retractEntry");
    return updated;
  });

  const restoreEntry = Effect.fn("AgentMemoryService.restoreEntry")(function* (
    entryId: string,
    guard?: RetractAgentMemoryScopeGuard,
  ) {
    const updated = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const [existing] = yield* sql<MemoryEntryRow>`
              SELECT
                entry_id,
                agent_profile_id,
                project_id,
                kind,
                trust,
                title,
                body,
                source_thread_id,
                source_run_id,
                created_at,
                retracted_at,
                superseded_by
              FROM agent_memory_entries
              WHERE entry_id = ${entryId}
            `;
          if (existing === undefined) {
            return yield* new AgentMemoryNotFoundError({ entryId });
          }
          yield* enforceScopeGuard(existing, guard, guard?.forbidOwnerRestore === true);

          yield* sql`
              UPDATE agent_memory_entries
              SET retracted_at = NULL
              WHERE entry_id = ${entryId}
            `;
          yield* sql`
              DELETE FROM agent_memory_fts
              WHERE entry_id = ${entryId}
            `;
          if (existing.superseded_by === null) {
            yield* sql`
                INSERT INTO agent_memory_fts (entry_id, title, body)
                VALUES (${existing.entry_id}, ${existing.title}, ${existing.body})
              `;
          }

          return rowToEntry({ ...existing, retracted_at: null });
        }),
      )
      .pipe(
        Effect.mapError((error) =>
          isAgentMemoryNotFoundError(error) || isUntrustedError(error)
            ? error
            : new AgentMemoryStorageError({
                operation: "restoreEntry",
                cause: error,
              }),
        ),
      );

    yield* syncMirrorFile(updated, "restoreEntry");
    return updated;
  });

  return AgentMemoryService.of({
    writeEntry,
    searchEntries,
    buildTurnBrief,
    retractEntry,
    restoreEntry,
  });
});

export const layer = Layer.effect(AgentMemoryService, make());

export const layerWithOptions = (options: AgentMemoryServiceOptions) =>
  Layer.effect(AgentMemoryService, make(options));
