import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2TurnItemJson,
  OrchestrationV2SearchThreadInput,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { claudeResumeCompactionAge } from "@t3tools/shared/claudeCompaction";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  extractInlineCodeSpans,
  inlineCodeHostPath,
  mayHaveHostPathInlineCode,
} from "@t3tools/shared/markdownLinks";
import { hostFilePaths, normalizeFileMetadataPath } from "@t3tools/shared/path";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { extractedTextPath } from "../attachmentPaths.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { JAVASCRIPT_TRIM_WHITESPACE } from "./deferredCommandMessage.ts";
import { opensWindowsDrivePaths } from "../workspace/hostDrivePath.ts";
import { makeStatHostPath } from "../workspace/hostPathStat.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionStoreV2Error,
} from "./ProjectionStore.ts";

export interface ThreadFindInput extends OrchestrationV2SearchThreadInput {
  /** Whether the caller may read host files. Without it chat links every path, so find does too,
   * and the counts do not tell which files exist. */
  readonly canReadFiles?: boolean;
}

interface FindRow {
  readonly position: number;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}
interface FindPayload extends FindRow {
  readonly payload: string;
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly type: OrchestrationV2TurnItem["type"];
  readonly emptyText: boolean;
}
interface FindDocument extends FindRow {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
}
interface RenderedDocument extends Omit<FindDocument, "count"> {
  readonly visual?: boolean;
  readonly segments: readonly string[];
  readonly sourceLength: number;
}
/** The host files a scan looked up, and whether each existed. */
type KnownFiles = ReadonlyMap<string, boolean>;
type CompletedScans = Map<
  string,
  {
    sequence: number;
    documents: readonly FindDocument[];
    files: KnownFiles;
  }
>;
type CachedFindRow = FindRow | RenderedDocument;

interface RenderedSnapshot {
  current:
    | {
        key: string;
        sequence: number;
        rows: readonly CachedFindRow[];
        files: KnownFiles;
      }
    | undefined;
}
class TextKey extends Data.Class<{
  text: string;
  role: "user" | "assistant" | "plan" | "sent";
  streaming: boolean;
  hasContext: boolean;
  cwd: string | undefined;
  skills: NonNullable<OrchestrationV2SearchThreadInput["skills"]>;
  theme: OrchestrationV2SearchThreadInput["theme"];
  missingFiles: readonly string[];
}> {}

function itemText(item: OrchestrationV2TurnItem): string {
  return item.type === "proposed_plan"
    ? item.markdown
    : item.type === "user_message" || item.type === "assistant_message"
      ? item.text
      : "";
}

interface SentRow extends Omit<FindDocument, "count"> {
  readonly sent: string;
}

function textKey(
  item: OrchestrationV2TurnItem,
  cwd: string | undefined,
  skills: TextKey["skills"],
  theme: TextKey["theme"],
  missingFiles: TextKey["missingFiles"],
) {
  return new TextKey({
    text: itemText(item),
    role:
      item.type === "proposed_plan" ? "plan" : item.type === "user_message" ? "user" : "assistant",
    streaming: item.type === "assistant_message" && item.streaming,
    hasContext: item.type === "user_message" && item.context !== undefined,
    cwd,
    skills,
    theme,
    missingFiles,
  });
}

type ThreadFindTextModule = typeof import("@t3tools/shared/threadFindText");

// The Markdown pipeline is a large import graph that most boots never search.
const loadThreadFindText = Effect.promise(() => import("@t3tools/shared/threadFindText"));

function parseText(
  threadFindText: ThreadFindTextModule,
  key: TextKey,
  windowsDrivePaths: boolean,
  homeDirectory: string,
): readonly string[] {
  const missingFiles = new Set(key.missingFiles);
  return key.role === "plan"
    ? threadFindText.searchablePlanSegments(
        key.text,
        key.cwd,
        key.theme,
        windowsDrivePaths,
        homeDirectory,
        missingFiles,
      )
    : (threadFindText.searchableMessageSegments(
        {
          role: key.role === "sent" ? "assistant" : key.role,
          text: key.text,
          streaming: key.streaming,
          context: key.hasContext ? { version: 1, records: [] } : undefined,
          sent: key.role === "sent",
        },
        key.cwd,
        key.skills,
        key.theme,
        windowsDrivePaths,
        homeDirectory,
        missingFiles,
      ) ?? []);
}

function documentFor(row: OrchestrationV2ProjectedTurnItem, count: number): FindDocument {
  return {
    position: row.position,
    visibility: row.visibility,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    entryId:
      row.item.type === "user_message" || row.item.type === "assistant_message"
        ? row.item.messageId
        : row.item.id,
    runId: row.item.runId,
    count,
  };
}

function countSegments(segments: readonly string[], query: string) {
  return segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0);
}

const LARGE_TEXT_CAPACITY = 32;
const RENDERED_SNAPSHOT_MAX_ROWS = 8192;
// Segments may retain slices of their source text, so the budget includes both.
const RENDERED_SNAPSHOT_MAX_CHARS = 2_097_152;

function cacheRenderedRows(
  rows: readonly (FindPayload | RenderedDocument | SentRow)[],
  rendered: readonly RenderedDocument[],
): readonly CachedFindRow[] | undefined {
  if (rows.length > RENDERED_SNAPSHOT_MAX_ROWS) return undefined;
  let charsLeft = RENDERED_SNAPSHOT_MAX_CHARS;
  const kept: CachedFindRow[] = [];
  for (const [index, doc] of rendered.entries()) {
    const size = doc.sourceLength + doc.segments.reduce((sum, text) => sum + text.length, 0);
    if (size <= charsLeft) {
      charsLeft -= size;
      kept.push(doc);
      continue;
    }
    const row = rows[index]!;
    // Cards, visuals and empty reply fallbacks depend on other rows in the snapshot.
    // A normal message or plan can be loaded on its own for the next query.
    if (!("payload" in row) || row.emptyText || row.type === "user_input_request") return undefined;
    const { position, visibility, sourceThreadId, sourceItemId } = row;
    kept.push({ position, visibility, sourceThreadId, sourceItemId });
  }
  return kept;
}

/** Source characters counted in already rendered messages before other work gets a turn. */
const RENDERED_SCAN_BATCH_LENGTH = 65_536;

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** How many letters and digits `a` and `b` share walking from `aAt` and `bAt`, skipping the rest. */
function sharedRun(a: string, aAt: number, b: string, bAt: number, step: 1 | -1): number {
  let shared = 0;
  for (;;) {
    while (a[aAt] !== undefined && !WORD_CHARACTER.test(a[aAt]!)) aAt += step;
    if (a[aAt] === undefined) return shared;
    while (b[bAt] !== undefined && !WORD_CHARACTER.test(b[bAt]!)) bAt += step;
    if (a[aAt] !== b[bAt]) return shared;
    shared++;
    aAt += step;
    bAt += step;
  }
}

/**
 * Where find starts in the start's entry. A search snippet is cut from the
 * message's source, which the rendered text differs from (markdown marks,
 * collapsed whitespace, paths shown as labels), so its hit is the rendered one
 * sharing the most letters and digits on both sides.
 */
function startOccurrence(
  segments: readonly string[],
  query: string,
  start: NonNullable<OrchestrationV2SearchThreadInput["start"]>,
): number {
  const { near } = start;
  if (!near) return start.occurrence;
  // Hits are numbered per segment, but a snippet reads on past a paragraph or heading.
  const whole = segments.join("\n");
  const symbolsOnly = !WORD_CHARACTER.test(query);
  let previousEnd = 0;
  let best = { occurrence: 0, shared: 0 };
  let occurrence = 0;
  let base = 0;
  for (const text of segments) {
    const lengths: number[] = [];
    const offsets = findThreadSearchOccurrences(text, query, lengths);
    for (const [index, offset] of offsets.entries()) {
      const at = base + offset;
      const end = at + lengths[index]!;
      const current = occurrence++;
      // Consecutive symbol hits with no letters or digits between them see the
      // same context on both sides. Score only the first, which wins the tie.
      if (symbolsOnly) {
        const sameContext = current > 0 && !WORD_CHARACTER.test(whole.slice(previousEnd, at));
        previousEnd = end;
        if (sameContext) continue;
      }
      const shared =
        sharedRun(near.before, near.before.length - 1, whole, at - 1, -1) +
        sharedRun(near.after, 0, whole, end, 1);
      if (shared > best.shared) best = { occurrence: current, shared };
    }
    base += text.length + 1;
  }
  return best.occurrence;
}

function selectMatch(
  documents: readonly FindDocument[],
  input: Pick<OrchestrationV2SearchThreadInput, "index" | "start" | "offset">,
) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}

function resultForSelection(
  selected: ReturnType<typeof selectMatch>,
  documents: readonly FindDocument[],
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  let startIndex = 0;
  const entries: Array<NonNullable<OrchestrationV2SearchThreadResult["navigation"]>[number]> = [];
  for (const { entryId, runId, count } of documents) {
    if (count === 0) continue;
    entries.push({ entryId, runId, count, startIndex });
    startIndex += count;
  }
  const selectedEntry = entries.findIndex((entry) => entry.entryId === selected.document?.entryId);
  const navigation =
    entries.length <= 17
      ? entries
      : Array.from(
          { length: 17 },
          (_, i) => entries[(selectedEntry + i - 8 + entries.length) % entries.length]!,
        );
  return {
    snapshotSequence,
    totalMatches: selected.totalMatches,
    activeIndex: selected.activeIndex,
    navigation,
    match:
      selected.document === null
        ? null
        : {
            entryId: selected.document.entryId,
            runId: selected.document.runId,
            occurrence: selected.occurrence,
          },
  };
}

export const makeThreadFind = Effect.fn("makeThreadFind")(function* (
  readIndex: (threadId: ThreadId) => Effect.Effect<
    readonly (Omit<FindRow, "position"> & {
      readonly item: Pick<OrchestrationV2TurnItem, "type" | "runId">;
    })[],
    ProjectionStoreV2Error
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
  // Chat shows inline `C:\x` as code where this host cannot open drive paths; find matches that.
  // Without a spawner the capability is unknown, and chat links drive paths when it is unknown.
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const windowsDrivePaths = yield* Effect.cached(
    Option.match(spawner, {
      onNone: () => Effect.succeed(true),
      onSome: (service) =>
        opensWindowsDrivePaths().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, service),
        ),
    }),
  );
  // Chat expands `~/` against this home, so find's chip labels do too.
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const path = yield* Effect.serviceOption(Path.Path);
  const statHostPath =
    fileSystem && config && Option.isSome(path) && Option.isSome(spawner)
      ? yield* makeStatHostPath.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(Path.Path, path.value),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
        )
      : null;
  const fileExists = (hostPath: string) =>
    statHostPath === null
      ? Effect.succeed(false)
      : Effect.map(statHostPath(hostPath), (found) => found !== null);
  /** Whether a file was created or deleted since a scan. No thread event reports that. */
  const filesChanged = (files: KnownFiles) =>
    Effect.map(
      Effect.forEach(
        files,
        ([hostPath, existed]) => Effect.map(fileExists(hostPath), (exists) => exists !== existed),
        { concurrency: 8 },
      ),
      (changes) => changes.includes(true),
    );
  // Chat shows inline code as written when it names a file this host does not have.
  const missingInlineCodeFiles = Effect.fnUntraced(function* (
    text: string,
    cwd: string | undefined,
    known: Map<string, boolean>,
    changedFiles: Effect.Effect<ReadonlySet<string>, ProjectionStoreReadError>,
  ) {
    if (statHostPath === null || !mayHaveHostPathInlineCode(text)) return [];
    const host = { cwd, homeDirectory, windowsDrivePaths: yield* windowsDrivePaths };
    const spans = [...new Set(extractInlineCodeSpans(text).map((span) => span.trim()))];
    const missing = yield* Effect.forEach(
      spans,
      Effect.fnUntraced(function* (span) {
        const hostPath = inlineCodeHostPath(span, host);
        if (hostPath === null) return [];
        const exists = known.get(hostPath) ?? (yield* fileExists(hostPath));
        known.set(hostPath, exists);
        return exists ? [] : [span];
      }),
      { concurrency: 8 },
    );
    const names = missing.flat();
    if (names.length === 0) return names;
    // As in chat, a file this thread deleted or moved keeps its link, whose menu opens the diff.
    const changed = yield* changedFiles;
    return names.filter((span) => {
      const hostPath = inlineCodeHostPath(span, host);
      return hostPath === null || !changed.has(normalizeFileMetadataPath(hostPath));
    });
  });
  const loadChangedFiles = Effect.fn("ThreadFind.loadChangedFiles")(function* (
    threadId: ThreadId,
    cwd: string,
  ) {
    const rows = yield* sql<{ repositoryCwd: string | null; path: string }>`
      SELECT DISTINCT
        CASE WHEN json_extract(scope.payload_json, '$.repositoryPath') IS NOT NULL
          THEN json_extract(scope.payload_json, '$.cwd') END AS repositoryCwd,
        json_extract(file.value, '$.path') AS path
      FROM orchestration_v2_projection_checkpoints AS checkpoint
      LEFT JOIN orchestration_v2_projection_checkpoint_scopes AS scope
        ON scope.scope_id = checkpoint.scope_id
      JOIN json_each(checkpoint.payload_json, '$.files') AS file
      WHERE checkpoint.thread_id = ${threadId}
        AND checkpoint.run_id IS NOT NULL
        AND checkpoint.status <> 'stale'
    `.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    return hostFilePaths(
      rows.map(({ repositoryCwd, path }) => ({ cwd: repositoryCwd ?? cwd, files: [{ path }] })),
    );
  });
  const encodeCacheKey = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        threadId: ThreadId,
        cwd: Schema.optional(Schema.String),
        query: Schema.optional(Schema.String),
        skills: OrchestrationV2SearchThreadInput.fields.skills,
        theme: OrchestrationV2SearchThreadInput.fields.theme,
        noneSelectedLabel: OrchestrationV2SearchThreadInput.fields.noneSelectedLabel,
        canReadFiles: Schema.Boolean,
        findSentMessages: Schema.Boolean,
        skipCaptainWork: Schema.Boolean,
      }),
    ),
  );
  const encodeThreadIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(ThreadId)));
  const encodeSources = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, id: TurnItemId }))),
  );
  const decodeOutput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
  const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
  const isSnapshotError = Schema.is(
    Schema.Union([ProjectionStoreReadError, ProjectionStoreThreadNotFoundError]),
  );
  const load = Effect.fn("ThreadFind.load")(function* (
    threadId: ThreadId,
    rows: readonly FindRow[],
  ) {
    if (rows.length === 0) return [];
    const sources = yield* encodeSources(
      rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
    ).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    const payloads = yield* sql<{
      thread_id: string;
      turn_item_id: string;
      payload_json: string;
      entry_id: string;
      run_id: OrchestrationV2TurnItem["runId"];
      item_type: OrchestrationV2TurnItem["type"];
      empty_text: number | null;
    }>`
      SELECT item.thread_id, item.turn_item_id, item.payload_json,
        COALESCE(json_extract(item.payload_json, '$.messageId'), item.turn_item_id) AS entry_id,
        json_extract(item.payload_json, '$.runId') AS run_id,
        json_extract(item.payload_json, '$.type') AS item_type,
        trim(json_extract(item.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}) = '' AS empty_text
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    const byThread = new Map<string, Map<string, (typeof payloads)[number]>>();
    for (const row of payloads) {
      let items = byThread.get(row.thread_id);
      if (!items) byThread.set(row.thread_id, (items = new Map()));
      items.set(row.turn_item_id, row);
    }
    return yield* Effect.forEach(rows, (row) => {
      const payload = byThread.get(row.sourceThreadId)?.get(row.sourceItemId);
      return payload === undefined
        ? Effect.fail(new ProjectionStoreReadError({ threadId }))
        : Effect.succeed({
            ...row,
            payload: payload.payload_json,
            entryId: payload.entry_id,
            runId: payload.run_id,
            type: payload.item_type,
            emptyText: payload.empty_text === 1,
          });
    });
  });
  const loadAll = Effect.fnUntraced(function* (threadId: ThreadId, rows: readonly FindRow[]) {
    const loaded: FindPayload[] = [];
    for (let start = 0; start < rows.length; start += 128) {
      loaded.push(...(yield* load(threadId, rows.slice(start, start + 128))));
    }
    return loaded;
  });
  const parse = (key: TextKey) =>
    Effect.zipWith(windowsDrivePaths, loadThreadFindText, (drivePaths, threadFindText) =>
      parseText(threadFindText, key, drivePaths, homeDirectory),
    );
  const makeTextCache = (capacity: number) => Cache.make({ capacity, lookup: parse });
  // Text keys are message content, so entries never go stale. Cache TTL only expires on access
  // and would keep the last searched threads forever. Each search borrows this for its whole
  // stream, and all of it is dropped once Find is idle.
  const findCaches = yield* RcRef.make({
    acquire: Effect.all({
      // Scans visit every message; a cache smaller than the thread churns without hits.
      text: makeTextCache(8192),
      // Bounded separately because each entry can hold a large body; typing reuses the parse.
      largeText: makeTextCache(LARGE_TEXT_CAPACITY),
      scans: Effect.sync((): CompletedScans => new Map()),
      rendered: Effect.sync((): RenderedSnapshot => ({ current: undefined })),
    }),
    idleTimeToLive: "1 minute",
  });
  const snapshot = Effect.fn("ThreadFind.snapshot")(
    function* (input: ThreadFindInput, scans: CompletedScans, renderedSnapshot: RenderedSnapshot) {
      const {
        threadId,
        theme,
        noneSelectedLabel,
        findSentMessages = false,
        skipCaptainWork = false,
      } = input;
      // The newest event of the thread and its fork sources identifies the snapshot. Reading it with
      // the thread answers a cached search in one round trip.
      const active = yield* sql<{
        cwd: string | null;
        promotedAt: string | null;
        sequence: number;
      }>`
      SELECT COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd,
        json_extract(t.payload_json, '$.captain.promotedAt') AS promotedAt, (
        WITH RECURSIVE source_threads(thread_id) AS (
          SELECT ${threadId}
          UNION
          SELECT json_extract(source.payload_json, '$.forkedFrom.threadId')
          FROM orchestration_v2_projection_threads source
          JOIN source_threads s ON s.thread_id = source.thread_id
          WHERE json_extract(source.payload_json, '$.forkedFrom.type') = 'run'
        )
        SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events
        -- The planner otherwise walks every V2 event backwards from the newest,
        -- which takes seconds for a thread that has been idle a long time.
        INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id IN (SELECT thread_id FROM source_threads)
      ) AS sequence
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL
    `;
      if (!active[0]) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      const { sequence } = active[0];
      const cwd = active[0].cwd ?? undefined;
      const hiddenFrom = skipCaptainWork ? active[0].promotedAt : null;
      const cacheKey = yield* encodeCacheKey({
        threadId,
        cwd,
        query: input.query,
        findSentMessages,
        skipCaptainWork,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
        ...(noneSelectedLabel === undefined ? {} : { noneSelectedLabel }),
        canReadFiles: input.canReadFiles === true,
      });
      // Completed scans keep counts only; a snippet's hit is found in the rendered text.
      const cached = input.start?.near ? undefined : scans.get(cacheKey);
      if (cached?.sequence === sequence) {
        const selected = selectMatch(cached.documents, input);
        scans.delete(cacheKey);
        scans.set(cacheKey, cached);
        return {
          result: resultForSelection(selected, cached.documents, cached.sequence),
          files: cached.files,
        };
      }
      const documentKey = yield* encodeCacheKey({
        threadId,
        cwd,
        findSentMessages,
        skipCaptainWork,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
        ...(noneSelectedLabel === undefined ? {} : { noneSelectedLabel }),
        canReadFiles: input.canReadFiles === true,
      });
      const rendered = renderedSnapshot.current;
      if (rendered?.key === documentKey && rendered.sequence === sequence) {
        const missing = rendered.rows.filter((row) => !("segments" in row));
        const loaded = yield* loadAll(threadId, missing);
        let index = 0;
        return {
          cachedRows: rendered.rows.map((row) => ("segments" in row ? row : loaded[index++]!)),
          files: rendered.files,
          cwd,
          sequence,
          cacheKey,
          documentKey,
        };
      }
      const index = yield* readIndex(threadId);
      const sourceThreadIds = [...new Set([threadId, ...index.map((row) => row.sourceThreadId)])];
      // Only fetch output for likely visuals and sent messages. The full payload can include the
      // entire HTML source.
      const renders = yield* sql<{
        thread_id: ThreadId;
        turn_item_id: TurnItemId;
        run_id: FindDocument["runId"];
        toolName: string;
        output: string | null;
        startedAt: string;
      }>`
        SELECT thread_id, turn_item_id, run_id,
          json_extract(payload_json, '$.toolName') AS toolName,
          payload_json -> '$.output' AS output,
          COALESCE(json_extract(payload_json, '$.startedAt'), json_extract(payload_json, '$.updatedAt')) AS startedAt
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id IN (SELECT value FROM json_each(${yield* encodeThreadIds(sourceThreadIds)}))
          AND type = 'dynamic_tool' AND status = 'completed'
          AND inline_work_output = 1
          AND (instr(toolName, 'html_render') > 0 OR instr(toolName, 'send_to_user') > 0
            OR instr(toolName, 'message_user') > 0 OR toolName = 'execute')
      `;
      const byId = new Map(renders.map((render) => [render.turn_item_id, render]));
      const visuals = renders.length
        ? index.flatMap((row, position) => {
            const render = byId.get(row.sourceItemId);
            return render?.thread_id === row.sourceThreadId
              ? [
                  {
                    ...render,
                    position,
                    visibility: row.visibility,
                    hidden: hiddenFrom !== null && render.startedAt >= hiddenFrom,
                  },
                ]
              : [];
          })
        : [];
      // From its promotion on, a captain's chat shows only what the user wrote and what it sent.
      const hiddenIds =
        hiddenFrom === null
          ? undefined
          : new Set(
              (yield* sql<{ id: TurnItemId }>`
                SELECT turn_item_id AS id
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId}
                  AND type IN ('user_message', 'assistant_message', 'proposed_plan', 'user_input_request')
                  AND COALESCE(json_extract(payload_json, '$.startedAt'), json_extract(payload_json, '$.updatedAt')) >= ${hiddenFrom}
                  AND (type <> 'user_message' OR json_extract(payload_json, '$.createdBy') IS NOT 'user')
              `).map(({ id }) => id),
            );
      const candidates = index
        .map((row, position) => ({ ...row, position }))
        .filter(
          (row) =>
            ["user_message", "assistant_message", "proposed_plan", "user_input_request"].includes(
              row.item.type,
            ) && !hiddenIds?.has(row.sourceItemId),
        );
      const payloads = yield* loadAll(threadId, candidates);
      // Only runs with an empty reply can hide its fallback, so other tool payloads stay unread.
      const emptyReplyRunIds = new Set(
        payloads.flatMap((row) =>
          row.type === "assistant_message" && row.emptyText && row.runId !== null
            ? [row.runId]
            : [],
        ),
      );
      const toolPayloads = yield* loadAll(
        threadId,
        index
          .map((row, position) => ({ ...row, position }))
          .filter(
            (row) =>
              row.item.type === "dynamic_tool" &&
              row.item.runId !== null &&
              emptyReplyRunIds.has(row.item.runId),
          ),
      );
      const compactedRunIds = new Set(
        index.flatMap((row) =>
          row.item.type === "compaction" && row.item.runId !== null ? [row.item.runId] : [],
        ),
      );
      return {
        payloads,
        toolPayloads,
        visuals,
        compactedRunIds,
        cwd,
        sequence,
        cacheKey,
        documentKey,
      };
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isSnapshotError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
        ),
      ),
  );
  const searchThreadStream = (input: ThreadFindInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { scans, rendered: renderedSnapshot, ...textCache } = yield* RcRef.get(findCaches);
        // Release SQLite before decoding and parsing. Both frames describe one snapshot.
        const cachedData = yield* snapshot(input, scans, renderedSnapshot);
        const stale = cachedData.files !== undefined && (yield* filesChanged(cachedData.files));
        // Another search can store an outdated scan meanwhile, so this one reads no cache.
        const data = stale ? yield* snapshot(input, new Map(), { current: undefined }) : cachedData;
        if (data.result) return Stream.succeed(data.result);
        const { cwd, sequence, cacheKey, documentKey } = data;
        const payloads = data.payloads ?? [];
        const toolPayloads = data.toolPayloads ?? [];
        const decode = (row: FindPayload) =>
          decodeItem(row.payload).pipe(
            Effect.map((item) => ({ ...row, item })),
            Effect.mapError(
              (cause) => new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          );
        // An answered question card shows its questions and answers, including an answer sent
        // during the same run, which must not match again as its own message.
        const foldedAnswerRunIds = new Map<string, OrchestrationV2TurnItem["runId"]>();
        const answeredCards = new Map<number, RenderedDocument>();
        for (const payload of payloads) {
          if (payload.type !== "user_input_request") continue;
          const decoded = yield* decode(payload);
          const { item } = decoded;
          if (item.type !== "user_input_request" || !item.questionAnswer) continue;
          foldedAnswerRunIds.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
          // The timeline replaces an answered Claude resume prompt with its run's compaction.
          if (
            item.runId !== null &&
            data.compactedRunIds?.has(item.runId) &&
            claudeResumeCompactionAge(item.questionAnswer) !== null
          )
            continue;
          // The web card shows only the stored question text, and its translated label for an
          // empty optional choice, which older clients do not send.
          const questionTextById = item.questionAnswer.questionTextById;
          const segments = questionAnswerEntries(item.questionAnswer, item.questions).flatMap(
            (entry) =>
              [
                questionTextById?.[entry.id],
                entry.noneSelected ? (input.noneSelectedLabel ?? "None selected") : entry.text,
              ].filter((text): text is string => Boolean(text)),
          );
          answeredCards.set(payload.position, {
            ...documentFor(decoded, 0),
            segments,
            sourceLength: segments.reduce((sum, text) => sum + text.length, 0),
          });
        }
        // The timeline hides an empty reply's fallback when its run shows an HTML render or MCP app.
        const embeddedResultRunIds = new Set<OrchestrationV2TurnItem["runId"]>();
        for (const payload of toolPayloads) {
          const { item } = yield* decode(payload);
          if (
            item.type === "dynamic_tool" &&
            ((item.status === "completed" && htmlRenderFromToolItem(item)) ||
              mcpAppFromToolItem(item))
          )
            embeddedResultRunIds.add(item.runId);
        }
        const uncached: Array<FindPayload | RenderedDocument | SentRow> = payloads.filter(
          (row) =>
            (row.type !== "user_input_request" || answeredCards.has(row.position)) &&
            !(row.type === "user_message" && foldedAnswerRunIds.get(row.entryId) === row.runId),
        );
        if (data.visuals?.length) {
          for (const visual of data.visuals) {
            const tool = {
              toolName: visual.toolName,
              output: Option.getOrUndefined(decodeOutput(visual.output)),
            };
            const entry = {
              position: visual.position,
              visibility: visual.visibility,
              sourceThreadId: visual.thread_id,
              sourceItemId: visual.turn_item_id,
              entryId: visual.turn_item_id,
              runId: visual.run_id,
            };
            const page = visual.hidden ? undefined : htmlRenderFromToolItem(tool);
            const sent =
              page || !input.findSentMessages ? undefined : sentMessageFromToolItem(tool);
            if (sent !== undefined) uncached.push({ ...entry, sent });
            if (!page || !fileSystem || !config) continue;
            const path = resolveAttachmentPathById({
              attachmentsDir: config.attachmentsDir,
              attachmentId: page.attachmentId,
            });
            if (!path?.endsWith(".html")) continue;
            const text = yield* fileSystem
              .readFileString(extractedTextPath(path))
              .pipe(Effect.orElseSucceed(() => ""));
            if (!text) continue;
            uncached.push({
              ...entry,
              visual: true,
              segments: [text],
              sourceLength: text.length,
            });
          }
          uncached.sort((a, b) => a.position - b.position);
        }
        const rows = data.cachedRows ?? uncached;
        const documents = new Map<number, FindDocument & RenderedDocument>();
        // Large bodies this scan resolved; the first LARGE_TEXT_CAPACITY are the ones it holds in
        // the LRU. Caching more would evict one the next keystroke's scan needs first, so every
        // lookup would miss; the rest are parsed once per scan instead.
        const largeSeen = MutableHashMap.empty<TextKey, readonly string[]>();
        const largeSegments = Effect.fnUntraced(function* (key: TextKey) {
          const seen = MutableHashMap.get(largeSeen, key);
          if (Option.isSome(seen)) return seen.value;
          const held = yield* Cache.getOption(textCache.largeText, key);
          const segments = Option.isSome(held)
            ? held.value
            : MutableHashMap.size(largeSeen) >= LARGE_TEXT_CAPACITY
              ? yield* parse(key)
              : yield* Cache.get(textCache.largeText, key);
          MutableHashMap.set(largeSeen, key, segments);
          return segments;
        });
        const knownFiles = new Map(data.files);
        // Read once per scan, and only when a message names a file the host does not have.
        const changedFiles = yield* Effect.cached(
          cwd === undefined
            ? Effect.succeed<ReadonlySet<string>>(new Set())
            : loadChangedFiles(input.threadId, cwd),
        );
        const missingFilesIn = (text: string) =>
          input.canReadFiles
            ? missingInlineCodeFiles(text, cwd, knownFiles, changedFiles)
            : Effect.succeed([]);
        let scannedLength = 0;
        const count = Effect.fnUntraced(function* (row: FindPayload | RenderedDocument | SentRow) {
          const cached = documents.get(row.position);
          if (cached) return cached;
          let rendered: RenderedDocument;
          const card = "segments" in row ? undefined : answeredCards.get(row.position);
          if ("segments" in row) {
            rendered = row;
          } else if (card) {
            rendered = card;
          } else if ("sent" in row) {
            const { sent, ...entry } = row;
            const key = new TextKey({
              text: sent,
              role: "sent",
              streaming: false,
              hasContext: false,
              cwd,
              skills: input.skills ?? [],
              theme: input.theme,
              missingFiles: yield* missingFilesIn(sent),
            });
            const segments = yield* Cache.get(textCache.text, key);
            rendered = { ...entry, segments, sourceLength: sent.length };
          } else {
            const decoded = yield* decode(row);
            const missingFiles = yield* missingFilesIn(itemText(decoded.item));
            const key = textKey(decoded.item, cwd, input.skills ?? [], input.theme, missingFiles);
            const segments =
              decoded.item.type === "assistant_message" &&
              row.emptyText &&
              embeddedResultRunIds.has(decoded.item.runId)
                ? []
                : key.text.length <= 32_768
                  ? yield* Cache.get(textCache.text, key)
                  : yield* largeSegments(key);
            rendered = { ...documentFor(decoded, 0), segments, sourceLength: key.text.length };
          }
          const hits = countSegments(rendered.segments, input.query);
          const document = {
            ...rendered,
            count: rendered.visual ? Math.min(1, hits) : hits,
          };
          documents.set(row.position, document);
          // Parsing a message can be slow; counting in rendered text is not, so it yields per batch.
          scannedLength += rendered.sourceLength;
          if (!("segments" in row) || scannedLength >= RENDERED_SCAN_BATCH_LENGTH) {
            scannedLength = 0;
            yield* Effect.yieldNow;
          }
          return document;
        });
        const finish = Effect.gen(function* () {
          for (const row of rows) yield* count(row);
          const ordered = rows.map((row) => documents.get(row.position)!);
          if (data.cachedRows === undefined) {
            const kept = cacheRenderedRows(rows, ordered);
            renderedSnapshot.current =
              kept === undefined
                ? undefined
                : { key: documentKey, sequence, rows: kept, files: knownFiles };
          }
          scans.delete(cacheKey);
          scans.set(cacheKey, {
            sequence,
            documents: ordered.map(
              ({ segments: _segments, sourceLength: _sourceLength, ...document }) => document,
            ),
            files: knownFiles,
          });
          if (scans.size > 8) {
            const oldest = scans.keys().next().value;
            if (oldest !== undefined) scans.delete(oldest);
          }
          const { start } = input;
          const startDocument = start?.near && ordered.find((doc) => doc.entryId === start.entryId);
          const from = startDocument
            ? {
                ...input,
                start: {
                  entryId: start.entryId,
                  occurrence: startOccurrence(startDocument.segments, input.query, start),
                },
              }
            : input;
          return resultForSelection(selectMatch(ordered, from), ordered, sequence);
        });
        if (input.index !== undefined || (input.offset ?? 0) !== 0)
          return Stream.fromEffect(finish);
        const anchor = Math.max(
          0,
          rows.findIndex((row) => row.entryId === input.start?.entryId),
        );
        for (let step = 0; step <= rows.length; step++) {
          const index = (anchor + step) % rows.length;
          const row = rows[index];
          if (!row) break;
          const document = yield* count(row);
          const occurrence =
            step === 0 && row.entryId === input.start?.entryId
              ? Math.min(
                  startOccurrence(document.segments, input.query, input.start),
                  document.count,
                )
              : 0;
          if (occurrence >= document.count) continue;
          const first: OrchestrationV2SearchThreadResult = {
            complete: false,
            snapshotSequence: sequence,
            totalMatches: 1,
            activeIndex: 0,
            match: { entryId: document.entryId, runId: document.runId, occurrence },
          };
          return Stream.concat(Stream.succeed(first), Stream.fromEffect(finish));
        }
        return Stream.fromEffect(finish);
      }),
    );
  return {
    searchThreadStream,
    searchThread: (input: ThreadFindInput) =>
      searchThreadStream(input).pipe(
        Stream.runCollect,
        Effect.map((results) => results[results.length - 1]!),
      ),
  };
});
