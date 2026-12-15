import {
  MessageId,
  type MoorageArtifact,
  MoorageArtifactChangedError,
  type MoorageArtifactFile,
  type MoorageArtifactKind,
  type MoorageArtifactMaker,
  MoorageArtifactNotFoundError,
  MoorageArtifactRejectedError,
  type MoorageArtifactsChange,
  type MoorageArtifactsListInput,
  type MoorageArtifactsListResult,
  type MoorageArtifactSummary,
  MoorageArtifactsUnavailableError,
  type MoorageArtifactVersion,
  MoorageNoteNode,
  MOORAGE_ARTIFACTS_PAGE_LIMIT,
  MOORAGE_NOTE_MAX_LENGTH,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ArtifactBytes from "./ArtifactBytes.ts";
import { noteWordCount } from "./artifactKind.ts";
import { type ArtifactSource, ArtifactSourceJson } from "./ArtifactSource.ts";

const DEFAULT_PAGE_SIZE = 60;

type StoreError = SqlError.SqlError | PlatformError.PlatformError;
type Facts = MoorageArtifact["facts"];

export interface ArtifactDraft {
  readonly kind: MoorageArtifactKind;
  readonly title: string;
  readonly madeBy: MoorageArtifactMaker;
  readonly madeAt: number;
  readonly thread: {
    readonly id: ThreadId;
    readonly title: string | null;
    readonly exists: boolean;
  } | null;
  readonly runId: RunId | null;
  readonly messageId: MessageId | null;
  readonly attachmentId: string | null;
  readonly projectId: ProjectId | null;
  readonly repositoryKey: string | null;
  readonly words?: string;
  readonly facts?: Facts;
  /** Snaps only: kept already fixed, at `madeAt`. */
  readonly fixed?: { readonly what: string };
  /**
   * What makes an agent's file the next version of an earlier one of its thread: its full path
   * where that is known. Its file name when left out; null joins it to nothing.
   */
  readonly series?: string | null;
}

export interface KeptFile {
  readonly name: string;
  readonly mimeType: string;
  readonly staged: ArtifactBytes.StagedBytes;
}

/** One file of a website, under its path in the site. */
export interface KeptSiteFile {
  readonly path: string;
  readonly mimeType: string;
  readonly staged: ArtifactBytes.StagedBytes;
}

export interface StoredArtifactFile extends MoorageArtifactFile {
  readonly path: string;
  readonly sha256: string;
}

export interface ArtifactChanges {
  readonly title?: string;
  readonly note?: MoorageNoteNode;
  readonly words?: string;
  readonly facts?: Facts;
  readonly picture?: KeptFile;
  /** Snaps only: what fixed it, or null to open it again. */
  readonly fixed?: { readonly what: string } | null;
}

/** The records of kept artifacts, their bytes, and what is still waiting to be kept. */
export class ArtifactStore extends Context.Service<
  ArtifactStore,
  {
    readonly heldDir: string;
    readonly stage: ArtifactBytes.ArtifactBytes["stage"];
    /** When this storage first existed. Things made earlier are not collected. */
    readonly bornAt: number;
    /** The last event of T3 Code that was looked at, or null before the first start. */
    readonly eventSequence: Effect.Effect<number | null, SqlError.SqlError>;

    readonly numberOfSource: (key: string) => Effect.Effect<number | null, SqlError.SqlError>;
    /** Writes down what has to be kept, and how far the events were read, in one step. */
    readonly remember: (
      sources: ReadonlyArray<ArtifactSource>,
      eventSequence?: number,
    ) => Effect.Effect<void, SqlError.SqlError>;
    readonly pendingKeys: Effect.Effect<ReadonlyArray<string>, SqlError.SqlError>;
    readonly pending: (
      key: string,
    ) => Effect.Effect<
      { readonly source: ArtifactSource; readonly attempts: number } | null,
      SqlError.SqlError
    >;
    readonly markFailed: (key: string) => Effect.Effect<void, SqlError.SqlError>;
    readonly forget: (key: string) => Effect.Effect<void, SqlError.SqlError>;

    /** Keeps a file under its source's key. The same source gives the record it already has. */
    readonly keep: (input: {
      readonly sourceKey: string;
      readonly draft: ArtifactDraft;
      readonly file: KeptFile;
    }) => Effect.Effect<number, StoreError>;
    /** Keeps a website's files as one artifact, named by its entry page. */
    readonly keepSite: (input: {
      readonly sourceKey: string;
      readonly draft: ArtifactDraft;
      readonly entry: string;
      readonly files: ReadonlyArray<KeptSiteFile>;
    }) => Effect.Effect<number, StoreError>;
    readonly addNote: (
      draft: ArtifactDraft,
      note: MoorageNoteNode,
    ) => Effect.Effect<number, MoorageArtifactRejectedError | MoorageArtifactsUnavailableError>;
    readonly addNotePicture: (
      number: number,
      file: KeptFile,
    ) => Effect.Effect<
      string,
      MoorageArtifactNotFoundError | MoorageArtifactRejectedError | MoorageArtifactsUnavailableError
    >;
    readonly update: (
      number: number,
      expectedRevision: number,
      changes: ArtifactChanges,
    ) => Effect.Effect<
      void,
      | MoorageArtifactNotFoundError
      | MoorageArtifactChangedError
      | MoorageArtifactRejectedError
      | MoorageArtifactsUnavailableError
    >;
    /** Bins every version of the artifacts, and says how many went in and when. */
    readonly remove: (
      numbers: ReadonlyArray<number>,
    ) => Effect.Effect<
      { readonly count: number; readonly removedAt: number | null },
      MoorageArtifactsUnavailableError
    >;
    /** Every version of the artifacts, or with `removedAt` only those binned at that moment. */
    readonly bringBack: (
      numbers: ReadonlyArray<number>,
      removedAt?: number,
    ) => Effect.Effect<number, MoorageArtifactsUnavailableError>;
    /** Deletes the records in the bin for good, and the bytes nothing else uses. */
    readonly emptyBin: Effect.Effect<number, MoorageArtifactsUnavailableError>;
    /** Finishes deleting bytes that a crash left behind. */
    readonly dropUnusedBytes: Effect.Effect<void, StoreError>;

    readonly list: (
      input: MoorageArtifactsListInput,
    ) => Effect.Effect<MoorageArtifactsListResult, MoorageArtifactsUnavailableError>;
    readonly get: (
      number: number,
    ) => Effect.Effect<
      MoorageArtifact,
      MoorageArtifactNotFoundError | MoorageArtifactsUnavailableError
    >;
    /** The artifact's own file, or one picture of a note. Null when there is none. */
    readonly fileOf: (
      number: number,
      pictureKey?: string,
    ) => Effect.Effect<StoredArtifactFile | null, SqlError.SqlError>;
    /** A website's entry page and the digest of its files; null for anything else. */
    readonly siteOf: (
      number: number,
    ) => Effect.Effect<
      { readonly entry: string; readonly sha256: string } | null,
      SqlError.SqlError
    >;
    /** One file of a website by its path in the site, with the digest of the site it is in. */
    readonly siteFileOf: (
      number: number,
      path: string,
    ) => Effect.Effect<
      { readonly path: string; readonly mimeType: string; readonly siteSha256: string } | null,
      SqlError.SqlError
    >;
    /** The state on subscribing, then one event after each change. */
    readonly changes: Stream.Stream<MoorageArtifactsChange, MoorageArtifactsUnavailableError>;

    /** Every version of the artifact, oldest first; empty when it was never made again. */
    readonly versionsOf: (
      number: number,
    ) => Effect.Effect<ReadonlyArray<MoorageArtifactVersion>, SqlError.SqlError>;
    /**
     * Runs a change of one artifact in one transaction, then tells the pages that show it, and not
     * the lists. `changed` is that artifact, or null when nothing they show changed. For the parts
     * kept beside the records, such as comments.
     */
    readonly commitChange: <A, E, R>(
      body: Effect.Effect<readonly [changed: number | null, value: A], E, R>,
    ) => Effect.Effect<A, E | SqlError.SqlError, R>;

    readonly threadsThatExist: Effect.Effect<ReadonlyArray<ThreadId>, SqlError.SqlError>;
    readonly renameThread: (id: ThreadId, title: string) => Effect.Effect<void, SqlError.SqlError>;
    readonly markThreadDeleted: (id: ThreadId) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("t3/moorage/artifacts/ArtifactStore") {}

interface SummaryRow {
  readonly number: number;
  readonly kind: MoorageArtifactKind;
  readonly title: string;
  readonly file_name: string | null;
  readonly mime_type: string | null;
  readonly size_bytes: number | null;
  readonly note_word_count: number | null;
  readonly made_by: "person" | "agent";
  readonly provider_instance_id: string | null;
  readonly made_at: number;
  readonly thread_id: string | null;
  readonly thread_title: string | null;
  readonly thread_deleted: number | null;
  readonly run_id: string | null;
  readonly message_id: string | null;
  readonly attachment_id: string | null;
  readonly project_id: string | null;
  readonly repository_key: string | null;
  readonly revision: number;
  readonly removed_at: number | null;
  readonly fixed_at: number | null;
  readonly fixed_what: string | null;
}

const FactsJson = Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String, Schema.String])));
const NoteJson = Schema.fromJsonString(MoorageNoteNode);
const encodeFacts = Schema.encodeSync(FactsJson);
const decodeFacts = Schema.decodeSync(FactsJson);
const encodeNote = Schema.encodeSync(NoteJson);
const decodeNote = Schema.decodeSync(NoteJson);
const encodeSource = Schema.encodeSync(ArtifactSourceJson);
const decodeSource = Schema.decodeSync(ArtifactSourceJson);

// SQLite lower-cases ASCII only, so a title is folded here and searched as it is stored.
const folded = (text: string) => text.normalize("NFC").toLowerCase();
const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const nullable = <A>(value: string | null, make: (value: string) => A) =>
  value === null ? null : make(value);

const summaryOf = (row: SummaryRow): MoorageArtifactSummary => ({
  number: row.number,
  kind: row.kind,
  title: row.title,
  file:
    row.file_name === null
      ? null
      : { name: row.file_name, mimeType: row.mime_type!, sizeBytes: row.size_bytes! },
  noteWordCount: row.note_word_count,
  madeBy:
    row.made_by === "person"
      ? { type: "person" }
      : {
          type: "agent",
          providerInstanceId: nullable(row.provider_instance_id, ProviderInstanceId.make),
        },
  madeAt: isoOf(row.made_at),
  thread:
    row.thread_id === null
      ? null
      : {
          id: ThreadId.make(row.thread_id),
          title: row.thread_title,
          exists: row.thread_deleted === 0,
        },
  runId: nullable(row.run_id, RunId.make),
  messageId: nullable(row.message_id, MessageId.make),
  attachmentId: row.attachment_id,
  projectId: nullable(row.project_id, ProjectId.make),
  repositoryKey: row.repository_key,
  revision: row.revision,
  removedAt: row.removed_at === null ? null : isoOf(row.removed_at),
  fixed: row.fixed_at === null ? null : { at: isoOf(row.fixed_at), what: row.fixed_what ?? "" },
});

const unavailable = (operation: "read" | "write") => (cause: StoreError) =>
  new MoorageArtifactsUnavailableError({ operation, cause });

const make: Effect.Effect<
  ArtifactStore["Service"],
  StoreError,
  MoorageDatabase.MoorageDatabase | Effect.Services<typeof ArtifactBytes.make> | Scope.Scope
> = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const bytes = yield* ArtifactBytes.make;
  const random = yield* SecureRandom.SecureRandom;
  // Sliding: a page that reads slowly needs only the newest list revision, which every change
  // carries. Room for a few changes of single artifacts, which each name only theirs.
  const changed = yield* Effect.acquireRelease(
    PubSub.sliding<MoorageArtifactsChange>(32),
    PubSub.shutdown,
  );
  // A file is put in place before its record names it, and deleted after its last record is gone.
  // One at a time, or emptying the bin could delete bytes that are about to be named again.
  const bytesLock = yield* Semaphore.make(1);

  const now = yield* Clock.currentTimeMillis;
  yield* sql`INSERT OR IGNORE INTO artifact_state (id, born_at) VALUES (1, ${now})`;
  const [state] = yield* sql<{ readonly born_at: number }>`SELECT born_at FROM artifact_state`;
  const bornAt = state!.born_at;

  const listRevision = sql<{ readonly list_revision: number }>`
    SELECT list_revision FROM artifact_state
  `.pipe(Effect.map(([row]) => row!.list_revision));

  /** The numbers, and every other version of the artifacts they name. */
  const wholeOf = (numbers: ReadonlyArray<number>) => sql`(
    SELECT value FROM json_each(${JSON.stringify(numbers)})
    UNION
    SELECT w.number FROM artifact_versions v JOIN artifact_versions w ON w.first = v.first
    WHERE v.number IN (SELECT value FROM json_each(${JSON.stringify(numbers)}))
  )`;

  /** Commits a change of one artifact, then tells the pages that show any version of it. */
  const committingOne = <A, E, R>(
    body: Effect.Effect<readonly [changed: number | null, value: A], E, R>,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [number, value] = yield* body;
          if (number === null) return { value, change: null };
          const rows = yield* sql<{ readonly value: number }>`
            SELECT value FROM ${wholeOf([number])} AS whole
          `;
          return {
            value,
            change: {
              revision: yield* listRevision,
              artifacts: rows.map((row) => row.value).toSorted((a, b) => a - b),
            },
          };
        }),
      )
      .pipe(
        Effect.tap(({ change }) =>
          change === null ? Effect.void : PubSub.publish(changed, change),
        ),
        Effect.map(({ value }) => value),
        Effect.uninterruptible,
      );

  /** Commits, then tells open pages. `false` means that nothing in the list changed. */
  const committing = <A, E, R>(body: Effect.Effect<readonly [changed: boolean, value: A], E, R>) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [isChanged, value] = yield* body;
          if (!isChanged) return { value, revision: null };
          const [row] = yield* sql<{ readonly list_revision: number }>`
            UPDATE artifact_state SET list_revision = list_revision + 1 RETURNING list_revision
          `;
          return { value, revision: row!.list_revision };
        }),
      )
      .pipe(
        Effect.tap(({ revision }) =>
          revision === null ? Effect.void : PubSub.publish(changed, { revision }),
        ),
        Effect.map(({ value }) => value),
        Effect.uninterruptible,
      );

  const numberOfSource = Effect.fn("ArtifactStore.numberOfSource")(function* (key: string) {
    const [row] = yield* sql<{ readonly number: number }>`
      SELECT number FROM artifact_sources WHERE source_key = ${key}
    `;
    return row?.number ?? null;
  });

  const markUnused = (sha256: string) =>
    sql`INSERT OR IGNORE INTO artifact_unused_bytes (sha256) VALUES (${sha256})`;

  const dropUnusedBytesLocked = Effect.gen(function* () {
    const rows = yield* sql<{ readonly sha256: string; readonly is_used: number }>`
      SELECT
        u.sha256,
        EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = u.sha256)
          OR EXISTS (SELECT 1 FROM artifact_note_pictures p WHERE p.sha256 = u.sha256)
          OR EXISTS (SELECT 1 FROM artifact_site_files s WHERE s.sha256 = u.sha256) AS is_used
      FROM artifact_unused_bytes u
    `;
    yield* Effect.forEach(
      rows,
      ({ sha256, is_used }) =>
        (is_used === 0 ? bytes.remove(sha256) : Effect.void).pipe(
          Effect.andThen(sql`DELETE FROM artifact_unused_bytes WHERE sha256 = ${sha256}`),
        ),
      { discard: true },
    );
  });
  const dropUnusedBytes = bytesLock
    .withPermit(dropUnusedBytesLocked)
    .pipe(Effect.withSpan("ArtifactStore.dropUnusedBytes"));
  // The records are right either way, and the next start tries the files again.
  const dropUnusedBytesQuietly = dropUnusedBytesLocked.pipe(
    Effect.catch((cause) => Effect.logWarning("Could not delete unused artifact bytes", { cause })),
  );

  /** Puts files in place for `use`, and takes them away again when no record came to name them. */
  const withSettled = <A, E, R>(
    staged: ReadonlyArray<ArtifactBytes.StagedBytes>,
    use: Effect.Effect<A, E, R>,
  ) =>
    Effect.forEach(staged, bytes.settle, { discard: true }).pipe(
      Effect.andThen(use),
      Effect.onError(() =>
        Effect.forEach(staged, ({ sha256 }) => markUnused(sha256), { discard: true }).pipe(
          Effect.andThen(dropUnusedBytesQuietly),
          Effect.ignore,
        ),
      ),
    );

  const insertThread = (thread: NonNullable<ArtifactDraft["thread"]>) => sql`
    INSERT INTO artifact_threads (thread_id, title, title_search, is_deleted)
    VALUES (
      ${thread.id}, ${thread.title}, ${folded(thread.title ?? "")}, ${thread.exists ? 0 : 1}
    )
    ON CONFLICT (thread_id) DO UPDATE SET
      title = COALESCE(excluded.title, title),
      title_search = CASE WHEN excluded.title IS NULL THEN title_search ELSE excluded.title_search END,
      is_deleted = excluded.is_deleted
  `;

  /** Only an agent's file in a thread joins others, and never a browser recording, all named alike. */
  const seriesOf = (draft: ArtifactDraft, fileName: string | null) =>
    draft.thread === null ||
    draft.madeBy.type !== "agent" ||
    draft.kind === "website" ||
    fileName === null ||
    (draft.kind === "video" && /^browser-recording\./.test(fileName))
      ? null
      : draft.series === undefined
        ? fileName
        : draft.series;

  const insertArtifact = Effect.fnUntraced(function* (
    draft: ArtifactDraft,
    content:
      | { readonly file: MoorageArtifactFile & { readonly sha256: string } }
      | { readonly noteWords: number },
  ) {
    if (draft.thread !== null) yield* insertThread(draft.thread);
    const file = "file" in content ? content.file : null;
    const [row] = yield* sql<{ readonly number: number }>`
      INSERT INTO artifacts ${sql.insert({
        kind: draft.kind,
        title: draft.title,
        title_search: folded(draft.title),
        file_name: file?.name ?? null,
        mime_type: file?.mimeType ?? null,
        size_bytes: file?.sizeBytes ?? null,
        sha256: file?.sha256 ?? null,
        words: draft.words ?? "",
        facts_json: encodeFacts(draft.facts ?? []),
        note_word_count: "noteWords" in content ? content.noteWords : null,
        made_by: draft.madeBy.type,
        provider_instance_id:
          draft.madeBy.type === "agent" ? draft.madeBy.providerInstanceId : null,
        made_at: draft.madeAt,
        thread_id: draft.thread?.id ?? null,
        run_id: draft.runId,
        message_id: draft.messageId,
        attachment_id: draft.attachmentId,
        project_id: draft.projectId,
        repository_key: draft.repositoryKey,
        series: seriesOf(draft, file?.name ?? null),
        ...(draft.fixed === undefined
          ? {}
          : { fixed_at: draft.madeAt, fixed_what: draft.fixed.what }),
      })} RETURNING number
    `;
    return row!.number;
  });

  /**
   * An agent's file made again in its thread under the same series is its next version, also of
   * one whose versions are all in the bin. Versions go by when each file was made, as a file can
   * be kept after a later one.
   */
  const joinVersions = Effect.fnUntraced(function* (number: number, draft: ArtifactDraft) {
    const [made] = yield* sql<{ readonly series: string | null }>`
      SELECT series FROM artifacts WHERE number = ${number}
    `;
    if (draft.thread === null || made === undefined || made.series === null) return;
    const [before] = yield* sql<{ readonly number: number; readonly first: number | null }>`
      SELECT a.number, v.first
      FROM artifacts a LEFT JOIN artifact_versions v ON v.number = a.number
      WHERE a.thread_id = ${draft.thread.id}
        AND a.kind = ${draft.kind}
        AND a.series = ${made.series}
        AND a.number <> ${number}
      ORDER BY a.number DESC
      LIMIT 1
    `;
    if (before === undefined) return;
    const first = before.first ?? before.number;
    if (before.first === null) {
      yield* sql`
        INSERT INTO artifact_versions (number, first, version) VALUES (${first}, ${first}, 1)
      `;
    }
    yield* sql`
      INSERT INTO artifact_versions (number, first, version) VALUES (${number}, ${first}, 0)
    `;
    yield* sql`
      UPDATE artifact_versions SET version = (
        SELECT COUNT(*)
        FROM artifact_versions w
        JOIN artifacts b ON b.number = w.number
        JOIN artifacts a ON a.number = artifact_versions.number
        WHERE w.first = artifact_versions.first
          AND (b.made_at < a.made_at OR (b.made_at = a.made_at AND b.number <= a.number))
      )
      WHERE first = ${first}
    `;
  });

  const keep: ArtifactStore["Service"]["keep"] = Effect.fn("ArtifactStore.keep")(
    function* ({ sourceKey, draft, file }) {
      const record = committing(
        Effect.gen(function* () {
          yield* sql`DELETE FROM artifact_pending WHERE source_key = ${sourceKey}`;
          const known = yield* numberOfSource(sourceKey);
          if (known !== null) {
            yield* markUnused(file.staged.sha256);
            return [false, known] as const;
          }
          // The same file shown again in its thread, under another path or in another message. A file
          // that went back to what an earlier version was is a new version, not that one.
          const [same] =
            draft.thread === null
              ? []
              : yield* sql<{ readonly number: number }>`
                  SELECT a.number FROM artifacts a
                  WHERE a.thread_id = ${draft.thread.id}
                    AND a.sha256 = ${file.staged.sha256}
                    AND a.file_name = ${file.name}
                    AND a.removed_at IS NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM artifact_versions v
                      JOIN artifact_versions w ON w.first = v.first AND w.version > v.version
                      JOIN artifacts n ON n.number = w.number AND n.removed_at IS NULL
                      WHERE v.number = a.number
                    )
                  LIMIT 1
                `;
          const number =
            same?.number ??
            (yield* insertArtifact(draft, {
              file: {
                name: file.name,
                mimeType: file.mimeType,
                sizeBytes: file.staged.sizeBytes,
                sha256: file.staged.sha256,
              },
            }).pipe(Effect.tap((made) => joinVersions(made, draft))));
          yield* sql`
            INSERT INTO artifact_sources (source_key, number) VALUES (${sourceKey}, ${number})
          `;
          return [same === undefined, number] as const;
        }),
      );
      const number = yield* withSettled([file.staged], record);
      yield* dropUnusedBytesQuietly;
      return number;
    },
    (effect) => bytesLock.withPermit(effect),
  );

  const keepSite: ArtifactStore["Service"]["keepSite"] = Effect.fn("ArtifactStore.keepSite")(
    function* ({ sourceKey, draft, entry, files }) {
      const staged = files.map((file) => file.staged);
      // A website's own sha256 is the digest of its paths and their bytes, which names no file.
      const sha256 = bytes.digest(
        files
          .map((file) => `${file.path}\t${file.staged.sha256}\n`)
          .toSorted()
          .join(""),
      );
      const sizeBytes = staged.reduce((total, file) => total + file.sizeBytes, 0);
      const record = committing(
        Effect.gen(function* () {
          yield* sql`DELETE FROM artifact_pending WHERE source_key = ${sourceKey}`;
          const known = yield* numberOfSource(sourceKey);
          if (known !== null) {
            yield* Effect.forEach(staged, (file) => markUnused(file.sha256), { discard: true });
            return [false, known] as const;
          }
          // The same website linked again in its thread, in another reply.
          const [same] =
            draft.thread === null
              ? []
              : yield* sql<{ readonly number: number }>`
                  SELECT number FROM artifacts
                  WHERE thread_id = ${draft.thread.id}
                    AND kind = 'website'
                    AND sha256 = ${sha256}
                    AND removed_at IS NULL
                  LIMIT 1
                `;
          let number = same?.number;
          if (number === undefined) {
            number = yield* insertArtifact(draft, {
              file: { name: entry, mimeType: "text/html", sizeBytes, sha256 },
            });
            const kept = number;
            yield* Effect.forEach(
              files,
              (file) =>
                sql`INSERT INTO artifact_site_files ${sql.insert({
                  number: kept,
                  path: file.path,
                  mime_type: file.mimeType,
                  size_bytes: file.staged.sizeBytes,
                  sha256: file.staged.sha256,
                })}`,
              { discard: true },
            );
          }
          yield* sql`
            INSERT INTO artifact_sources (source_key, number) VALUES (${sourceKey}, ${number})
          `;
          return [same === undefined, number] as const;
        }),
      );
      const number = yield* withSettled(staged, record);
      yield* dropUnusedBytesQuietly;
      return number;
    },
    (effect) => bytesLock.withPermit(effect),
  );

  const checkedNote = Effect.fnUntraced(function* (note: MoorageNoteNode) {
    const json = encodeNote(note);
    return json.length > MOORAGE_NOTE_MAX_LENGTH
      ? yield* new MoorageArtifactRejectedError({ reason: "note-too-long" })
      : json;
  });

  const addNote: ArtifactStore["Service"]["addNote"] = Effect.fn("ArtifactStore.addNote")(
    function* (draft, note) {
      const json = yield* checkedNote(note);
      return yield* committing(
        Effect.gen(function* () {
          const number = yield* insertArtifact(draft, { noteWords: noteWordCount(note) });
          yield* sql`INSERT INTO artifact_notes (number, note_json) VALUES (${number}, ${json})`;
          return [true, number] as const;
        }),
      ).pipe(Effect.mapError(unavailable("write")));
    },
  );

  const readForChange = Effect.fnUntraced(function* (number: number) {
    const [row] = yield* sql<{
      readonly kind: MoorageArtifactKind;
      readonly revision: number;
      readonly removed_at: number | null;
      readonly sha256: string | null;
    }>`SELECT kind, revision, removed_at, sha256 FROM artifacts WHERE number = ${number}`;
    if (row === undefined) return yield* new MoorageArtifactNotFoundError({ number });
    if (row.removed_at !== null) {
      return yield* new MoorageArtifactRejectedError({ reason: "in-bin" });
    }
    return row;
  });

  const addNotePicture: ArtifactStore["Service"]["addNotePicture"] = Effect.fn(
    "ArtifactStore.addNotePicture",
  )(
    function* (number, file) {
      const key = yield* random.uuidV4();
      const record = sql.withTransaction(
        Effect.gen(function* () {
          const row = yield* readForChange(number);
          if (row.kind !== "note") {
            return yield* new MoorageArtifactRejectedError({ reason: "not-a-note" });
          }
          yield* sql`INSERT INTO artifact_note_pictures ${sql.insert({
            number,
            picture_key: key,
            file_name: file.name,
            mime_type: file.mimeType,
            size_bytes: file.staged.sizeBytes,
            sha256: file.staged.sha256,
          })}`;
        }),
      );
      yield* withSettled([file.staged], record);
      return key;
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(unavailable("write")(cause)),
      PlatformError: (cause) => Effect.fail(unavailable("write")(cause)),
    }),
    (effect) => bytesLock.withPermit(effect),
  );

  const update: ArtifactStore["Service"]["update"] = Effect.fn("ArtifactStore.update")(
    function* (number, expectedRevision, changes) {
      const noteJson = changes.note === undefined ? undefined : yield* checkedNote(changes.note);
      const { picture, fixed } = changes;
      const at = yield* Clock.currentTimeMillis;
      const record = committing(
        Effect.gen(function* () {
          const row = yield* readForChange(number);
          if (row.revision !== expectedRevision) {
            return yield* new MoorageArtifactChangedError({ number, revision: row.revision });
          }
          if (changes.note !== undefined && row.kind !== "note") {
            return yield* new MoorageArtifactRejectedError({ reason: "not-a-note" });
          }
          const changesSnap =
            changes.words !== undefined ||
            changes.facts !== undefined ||
            picture !== undefined ||
            fixed !== undefined;
          if (changesSnap && row.kind !== "snap") {
            return yield* new MoorageArtifactRejectedError({ reason: "not-a-snap" });
          }
          if (noteJson !== undefined) {
            yield* sql`UPDATE artifact_notes SET note_json = ${noteJson} WHERE number = ${number}`;
          }
          if (picture !== undefined && row.sha256 !== null) yield* markUnused(row.sha256);
          // A link shows the picture it was made for; a new picture is not that one.
          if (picture !== undefined) {
            const at = yield* Clock.currentTimeMillis;
            yield* sql`
              UPDATE artifact_shares SET stopped_at = ${at}
              WHERE number = ${number} AND stopped_at IS NULL
            `;
          }
          yield* sql`
            UPDATE artifacts SET ${sql.update({
              revision: row.revision + 1,
              ...(changes.title === undefined
                ? {}
                : { title: changes.title, title_search: folded(changes.title) }),
              ...(changes.note === undefined
                ? {}
                : { note_word_count: noteWordCount(changes.note) }),
              ...(changes.words === undefined ? {} : { words: changes.words }),
              ...(changes.facts === undefined ? {} : { facts_json: encodeFacts(changes.facts) }),
              ...(fixed === undefined
                ? {}
                : fixed === null
                  ? { fixed_at: null, fixed_what: null }
                  : { fixed_at: at, fixed_what: fixed.what.trim() }),
              ...(picture === undefined
                ? {}
                : {
                    file_name: picture.name,
                    mime_type: picture.mimeType,
                    size_bytes: picture.staged.sizeBytes,
                    sha256: picture.staged.sha256,
                  }),
            })}
            WHERE number = ${number}
          `;
          return [true, undefined] as const;
        }),
      );
      yield* picture === undefined ? record : withSettled([picture.staged], record);
      yield* dropUnusedBytesQuietly;
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(unavailable("write")(cause)),
      PlatformError: (cause) => Effect.fail(unavailable("write")(cause)),
    }),
    (effect) => bytesLock.withPermit(effect),
  );

  const remove: ArtifactStore["Service"]["remove"] = Effect.fn("ArtifactStore.remove")(
    function* (numbers) {
      const at = yield* Clock.currentTimeMillis;
      return yield* committing(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly number: number }>`
            UPDATE artifacts SET removed_at = ${at}
            WHERE number IN ${wholeOf(numbers)} AND removed_at IS NULL
            RETURNING number
          `;
          // The bin ends a link for good: bringing the artifact back never opens it again.
          if (rows.length > 0) {
            yield* sql`
              UPDATE artifact_shares SET stopped_at = ${at}
              WHERE number IN ${sql.in(rows.map((row) => row.number))} AND stopped_at IS NULL
            `;
          }
          const count = rows.length;
          return [count > 0, { count, removedAt: count > 0 ? at : null }] as const;
        }),
      );
    },
    Effect.mapError(unavailable("write")),
  );

  const bringBack: ArtifactStore["Service"]["bringBack"] = Effect.fn("ArtifactStore.bringBack")(
    (numbers: ReadonlyArray<number>, removedAt?: number) =>
      committing(
        sql`
          UPDATE artifacts SET removed_at = NULL
          WHERE number IN ${wholeOf(numbers)}
            AND ${removedAt === undefined ? sql`removed_at IS NOT NULL` : sql`removed_at = ${removedAt}`}
          RETURNING number
        `.pipe(Effect.map((rows) => [rows.length > 0, rows.length] as const)),
      ),
    Effect.mapError(unavailable("write")),
  );

  const emptyBin = bytesLock
    .withPermit(
      committing(
        Effect.gen(function* () {
          yield* sql`
            INSERT OR IGNORE INTO artifact_unused_bytes (sha256)
            SELECT sha256 FROM artifacts WHERE removed_at IS NOT NULL AND sha256 IS NOT NULL
            UNION
            SELECT p.sha256 FROM artifact_note_pictures p
            JOIN artifacts a ON a.number = p.number WHERE a.removed_at IS NOT NULL
            UNION
            SELECT s.sha256 FROM artifact_site_files s
            JOIN artifacts a ON a.number = s.number WHERE a.removed_at IS NOT NULL
          `;
          const rows = yield* sql`
            DELETE FROM artifacts WHERE removed_at IS NOT NULL RETURNING number
          `;
          return [rows.length > 0, rows.length] as const;
        }),
      ).pipe(Effect.tap(() => dropUnusedBytesQuietly)),
    )
    .pipe(Effect.mapError(unavailable("write")), Effect.withSpan("ArtifactStore.emptyBin"));

  const summaryColumns = sql.literal(`
    a.number, a.kind, a.title, a.file_name, a.mime_type, a.size_bytes, a.note_word_count,
    a.made_by, a.provider_instance_id, a.made_at, a.thread_id, t.title AS thread_title,
    t.is_deleted AS thread_deleted, a.run_id, a.message_id, a.attachment_id, a.project_id,
    a.repository_key, a.revision, a.removed_at, a.fixed_at, a.fixed_what
  `);

  const narrowing = (input: MoorageArtifactsListInput) => {
    const conditions: Array<Statement.Fragment> = [
      input.inBin === true ? sql`a.removed_at IS NOT NULL` : sql`a.removed_at IS NULL`,
    ];
    if (input.threadId !== undefined) conditions.push(sql`a.thread_id = ${input.threadId}`);
    if (input.fixed !== undefined) {
      conditions.push(
        input.fixed
          ? sql`a.kind = 'snap' AND a.fixed_at IS NOT NULL`
          : sql`a.kind = 'snap' AND a.fixed_at IS NULL`,
      );
    }
    // In the bin too, an artifact stands once: as its newest version there.
    if (input.newest === true) {
      conditions.push(sql`NOT EXISTS (
        SELECT 1 FROM artifact_versions v
        JOIN artifact_versions w ON w.first = v.first AND w.version > v.version
        JOIN artifacts n ON n.number = w.number
          AND (n.removed_at IS NULL) = (a.removed_at IS NULL)
        WHERE v.number = a.number
      )`);
    }
    const { projectIds, repositoryKeys } = input;
    if (projectIds !== undefined || repositoryKeys !== undefined) {
      const places = [
        ...(projectIds?.length ? [sql`a.project_id IN ${sql.in(projectIds)}`] : []),
        ...(repositoryKeys?.length
          ? [sql`a.repository_key IN ${sql.in(repositoryKeys.map((key) => key.toLowerCase()))}`]
          : []),
      ];
      // Asked for no place at all, as for a Product that has none yet: nothing belongs there.
      conditions.push(places.length === 0 ? sql`FALSE` : sql.or(places));
    }
    for (const word of folded(input.words ?? "")
      .split(/\s+/)
      .filter(Boolean)) {
      const digits = /^#?(\d+)$/.exec(word)?.[1];
      conditions.push(
        sql.or([
          sql`instr(a.title_search, ${word}) > 0`,
          sql`instr(t.title_search, ${word}) > 0`,
          ...(digits === undefined ? [] : [sql`CAST(a.number AS TEXT) LIKE ${`${digits}%`}`]),
        ]),
      );
    }
    return conditions;
  };

  const list: ArtifactStore["Service"]["list"] = Effect.fn("ArtifactStore.list")(
    function* (input) {
      const limit = Math.min(input.limit ?? DEFAULT_PAGE_SIZE, MOORAGE_ARTIFACTS_PAGE_LIMIT);
      const conditions = narrowing(input);
      // Read first: a change that lands between these reads then still looks newer to the page.
      const revision = yield* listRevision;
      const counts = yield* sql<{ readonly kind: MoorageArtifactKind; readonly count: number }>`
        SELECT a.kind, COUNT(*) AS count
        FROM artifacts a LEFT JOIN artifact_threads t ON t.thread_id = a.thread_id
        WHERE ${sql.and(conditions)}
        GROUP BY a.kind
      `;
      const rows = yield* sql<SummaryRow>`
        SELECT ${summaryColumns}
        FROM artifacts a LEFT JOIN artifact_threads t ON t.thread_id = a.thread_id
        WHERE ${sql.and([
          ...conditions,
          ...(input.kind === undefined ? [] : [sql`a.kind = ${input.kind}`]),
          ...(input.before === undefined ? [] : [sql`a.number < ${input.before}`]),
        ])}
        ORDER BY a.number DESC
        LIMIT ${limit + 1}
      `;
      const page = rows.slice(0, limit);
      return {
        artifacts: page.map(summaryOf),
        next: rows.length > limit ? page.at(-1)!.number : null,
        counts: counts.map(({ kind, count }) => ({ kind, count })),
        revision,
      };
    },
    Effect.mapError(unavailable("read")),
  );

  const get: ArtifactStore["Service"]["get"] = Effect.fn("ArtifactStore.get")(
    function* (number) {
      const [row] = yield* sql<
        SummaryRow & {
          readonly words: string;
          readonly facts_json: string;
          readonly note_json: string | null;
        }
      >`
        SELECT ${summaryColumns}, a.words, a.facts_json, n.note_json
        FROM artifacts a
        LEFT JOIN artifact_threads t ON t.thread_id = a.thread_id
        LEFT JOIN artifact_notes n ON n.number = a.number
        WHERE a.number = ${number}
      `;
      if (row === undefined) return yield* new MoorageArtifactNotFoundError({ number });
      return {
        ...summaryOf(row),
        words: row.words,
        facts: decodeFacts(row.facts_json),
        note: row.note_json === null ? null : decodeNote(row.note_json),
      };
    },
    Effect.catchTags({ SqlError: (cause) => Effect.fail(unavailable("read")(cause)) }),
  );

  const fileOf: ArtifactStore["Service"]["fileOf"] = Effect.fn("ArtifactStore.fileOf")(
    function* (number, pictureKey) {
      const [row] = yield* sql<{
        readonly file_name: string | null;
        readonly mime_type: string;
        readonly size_bytes: number;
        readonly sha256: string;
      }>`
        SELECT file_name, mime_type, size_bytes, sha256
        FROM ${pictureKey === undefined ? sql`artifacts` : sql`artifact_note_pictures`}
        WHERE number = ${number}
        ${pictureKey === undefined ? sql`AND kind <> 'website'` : sql`AND picture_key = ${pictureKey}`}
      `;
      const path = row === undefined || row.file_name === null ? null : bytes.pathOf(row.sha256);
      return path === null
        ? null
        : {
            path,
            name: row!.file_name!,
            mimeType: row!.mime_type,
            sizeBytes: row!.size_bytes,
            sha256: row!.sha256,
          };
    },
  );

  const siteOf: ArtifactStore["Service"]["siteOf"] = Effect.fn("ArtifactStore.siteOf")(
    function* (number) {
      const [row] = yield* sql<{ readonly file_name: string; readonly sha256: string }>`
        SELECT file_name, sha256 FROM artifacts WHERE number = ${number} AND kind = 'website'
      `;
      return row === undefined ? null : { entry: row.file_name, sha256: row.sha256 };
    },
  );

  const siteFileOf: ArtifactStore["Service"]["siteFileOf"] = Effect.fn("ArtifactStore.siteFileOf")(
    function* (number, sitePath) {
      const [row] = yield* sql<{
        readonly mime_type: string;
        readonly sha256: string;
        readonly site_sha256: string;
      }>`
        SELECT f.mime_type, f.sha256, a.sha256 AS site_sha256
        FROM artifact_site_files f JOIN artifacts a ON a.number = f.number
        WHERE f.number = ${number} AND f.path = ${sitePath}
      `;
      const path = row === undefined ? null : bytes.pathOf(row.sha256);
      return path === null
        ? null
        : { path, mimeType: row!.mime_type, siteSha256: row!.site_sha256 };
    },
  );

  const changes: ArtifactStore["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the read, so a change in between is not missed.
      const subscription = yield* PubSub.subscribe(changed);
      const revision = yield* listRevision;
      return Stream.concat(Stream.make({ revision }), Stream.fromSubscription(subscription));
    }).pipe(Effect.mapError(unavailable("read"))),
  );

  const remember: ArtifactStore["Service"]["remember"] = Effect.fn("ArtifactStore.remember")(
    (sources: ReadonlyArray<ArtifactSource>, eventSequence?: number) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* Effect.forEach(
            sources,
            (source) => sql`
              INSERT OR IGNORE INTO artifact_pending (source_key, source_json)
              SELECT ${source.key}, ${encodeSource(source)}
              WHERE NOT EXISTS (SELECT 1 FROM artifact_sources WHERE source_key = ${source.key})
            `,
            { discard: true },
          );
          if (eventSequence !== undefined) {
            yield* sql`UPDATE artifact_state SET event_sequence = ${eventSequence}`;
          }
        }),
      ),
  );

  return ArtifactStore.of({
    heldDir: bytes.heldDir,
    stage: bytes.stage,
    bornAt,
    eventSequence: sql<{ readonly event_sequence: number | null }>`
      SELECT event_sequence FROM artifact_state
    `.pipe(Effect.map(([row]) => row!.event_sequence)),
    numberOfSource,
    remember,
    pendingKeys: sql<{ readonly source_key: string }>`
      SELECT source_key FROM artifact_pending ORDER BY json_extract(source_json, '$.madeAt')
    `.pipe(Effect.map((rows) => rows.map((row) => row.source_key))),
    pending: Effect.fn("ArtifactStore.pending")(function* (key) {
      const [row] = yield* sql<{ readonly source_json: string; readonly attempts: number }>`
        SELECT source_json, attempts FROM artifact_pending WHERE source_key = ${key}
      `;
      return row === undefined
        ? null
        : { source: decodeSource(row.source_json), attempts: row.attempts };
    }),
    markFailed: Effect.fn("ArtifactStore.markFailed")((key) =>
      sql`UPDATE artifact_pending SET attempts = attempts + 1 WHERE source_key = ${key}`.pipe(
        Effect.asVoid,
      ),
    ),
    forget: Effect.fn("ArtifactStore.forget")((key) =>
      sql`DELETE FROM artifact_pending WHERE source_key = ${key}`.pipe(Effect.asVoid),
    ),
    keep,
    keepSite,
    addNote,
    addNotePicture,
    update,
    remove,
    bringBack,
    emptyBin,
    dropUnusedBytes,
    list,
    get,
    fileOf,
    siteOf,
    siteFileOf,
    changes,
    versionsOf: Effect.fn("ArtifactStore.versionsOf")(function* (number) {
      const rows = yield* sql<{
        readonly number: number;
        readonly version: number;
        readonly made_at: number;
        readonly removed_at: number | null;
        readonly open_comments: number;
      }>`
        SELECT
          a.number, w.version, a.made_at, a.removed_at,
          (
            SELECT COUNT(*) FROM artifact_comments c
            WHERE c.number = a.number AND c.resolved_at IS NULL
          ) AS open_comments
        FROM artifact_versions v
        JOIN artifact_versions w ON w.first = v.first
        JOIN artifacts a ON a.number = w.number
        WHERE v.number = ${number}
        ORDER BY w.version
      `;
      return rows.map((row) => ({
        number: row.number,
        version: row.version,
        madeAt: isoOf(row.made_at),
        removedAt: row.removed_at === null ? null : isoOf(row.removed_at),
        openComments: row.open_comments,
      }));
    }),
    commitChange: committingOne,
    threadsThatExist: sql<{ readonly thread_id: string }>`
      SELECT thread_id FROM artifact_threads WHERE is_deleted = 0
    `.pipe(Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id)))),
    renameThread: Effect.fn("ArtifactStore.renameThread")((id, title) =>
      committing(
        sql`
          UPDATE artifact_threads SET title = ${title}, title_search = ${folded(title)}
          WHERE thread_id = ${id} AND title IS NOT ${title}
          RETURNING thread_id
        `.pipe(Effect.map((rows) => [rows.length > 0, undefined] as const)),
      ),
    ),
    markThreadDeleted: Effect.fn("ArtifactStore.markThreadDeleted")((id) =>
      committing(
        sql`
          UPDATE artifact_threads SET is_deleted = 1
          WHERE thread_id = ${id} AND is_deleted = 0
          RETURNING thread_id
        `.pipe(Effect.map((rows) => [rows.length > 0, undefined] as const)),
      ),
    ),
  });
});

export const layer = Layer.effect(ArtifactStore, make);
