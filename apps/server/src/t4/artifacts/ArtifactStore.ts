import {
  type Artifact,
  type ArtifactChange,
  ArtifactError,
  ArtifactId,
  ARTIFACT_LIST_MAX,
  ARTIFACT_MAX_BYTES,
  ARTIFACT_TITLE_MAX_CHARS,
  type ArtifactList,
  type ArtifactListInput,
  type ArtifactRenameInput,
  type ArtifactRestoreInput,
  type ArtifactSaveInput,
  type ArtifactSummary,
  type ArtifactVersion,
} from "@t3tools/contracts/artifacts";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isTextArtifact } from "@t3tools/shared/artifacts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { resolveAttachmentRelativePath } from "../../attachmentPaths.ts";
import {
  attachmentFileExtension,
  createAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  removeAttachmentFiles,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { artifactError } from "./artifactError.ts";
import { type ArtifactSourceInput, readArtifactSource } from "./artifactSource.ts";

/**
 * Artifact files sit with the chat attachments under this prefix, so every client's viewer and
 * signed URL already works on them. Deleting a thread removes only the ids its own messages and
 * tool calls carry, so an artifact stays when its thread goes.
 */
const ATTACHMENT_PREFIX = "artifact";

interface ArtifactPublishInput {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly title?: string | undefined;
  readonly note?: string | undefined;
  readonly artifactId?: ArtifactId | undefined;
  /** The version the agent last saw. Needed to publish over a person's edit. */
  readonly baseVersion?: number | undefined;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | null;
  readonly sourcePath?: string | undefined;
  readonly author: ArtifactVersion["author"];
}

export interface ArtifactPublished {
  readonly artifact: Artifact;
  readonly outcome: "created" | "updated" | "unchanged";
  /** Local files a page loads that could not be packed into it. */
  readonly missing: ReadonlyArray<string>;
}

/** What a public link shows, as the owner chose it, and the address it was made for. */
export interface StoredArtifactShare {
  readonly shareId: string;
  readonly host: string;
  readonly title: string;
  readonly version: number;
  readonly createdAt: string;
  readonly expiresAt: string;
}

type PublishedFrom<Content> = Omit<ArtifactPublishInput, "fileName" | "bytes" | "sourcePath"> &
  Content;

export class ArtifactStore extends Context.Service<
  ArtifactStore,
  {
    readonly list: (input: ArtifactListInput) => Effect.Effect<ArtifactList, ArtifactError>;
    readonly get: (id: ArtifactId) => Effect.Effect<Artifact, ArtifactError>;
    readonly publishText: (
      input: PublishedFrom<{ readonly fileName: string; readonly content: string }>,
    ) => Effect.Effect<ArtifactPublished, ArtifactError>;
    /** Copies a file. Publishing the same one again from the same thread adds a version. */
    readonly publishFile: (
      input: PublishedFrom<ArtifactSourceInput>,
    ) => Effect.Effect<ArtifactPublished, ArtifactError>;
    /** A person's edit: the next version, or more typing in the round of editing that made it. */
    readonly save: (input: ArtifactSaveInput) => Effect.Effect<Artifact, ArtifactError>;
    /** The artifact for an agent to read. Typing after this adds a version, so its copy holds. */
    readonly endEdit: (id: ArtifactId) => Effect.Effect<Artifact, ArtifactError>;
    /** Brings an old version back as the next one, so nothing after it is lost. */
    readonly restore: (input: ArtifactRestoreInput) => Effect.Effect<Artifact, ArtifactError>;
    readonly rename: (input: ArtifactRenameInput) => Effect.Effect<Artifact, ArtifactError>;
    readonly findShare: (
      match: { readonly artifactId: ArtifactId } | { readonly shareId: string },
    ) => Effect.Effect<
      (StoredArtifactShare & { readonly artifactId: ArtifactId }) | null,
      ArtifactError
    >;
    /** Sets the artifact's one public link, or ends it. */
    readonly setShare: (
      id: ArtifactId,
      share: StoredArtifactShare | null,
    ) => Effect.Effect<Artifact, ArtifactError>;
    /** Deletes the artifact, its public link and the files of all its versions. */
    readonly remove: (id: ArtifactId) => Effect.Effect<boolean, ArtifactError>;
    /** Live changes only: a new subscriber gets nothing that happened before it. */
    readonly changes: Stream.Stream<ArtifactChange>;
    /** Where a version's bytes are on this machine. */
    readonly filePath: (version: ArtifactVersion) => Effect.Effect<string, ArtifactError>;
    readonly readText: (version: ArtifactVersion) => Effect.Effect<string, ArtifactError>;
  }
>()("t3/t4/artifacts/ArtifactStore") {}

const VersionRow = Schema.Struct({
  version: Schema.Int,
  attachmentId: Schema.String,
  fileName: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Int,
  author: Schema.Literals(["agent", "user"]),
  note: Schema.NullOr(Schema.String),
  versionCreatedAt: Schema.String,
});
const SummaryRow = Schema.Struct({
  ...VersionRow.fields,
  id: ArtifactId,
  title: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  shareVersion: Schema.NullOr(Schema.Int),
  shareCreatedAt: Schema.NullOr(Schema.String),
  shareExpiresAt: Schema.NullOr(Schema.String),
});
const decodeVersions = Schema.decodeUnknownEffect(Schema.Array(VersionRow));
const decodeSummaries = Schema.decodeUnknownEffect(Schema.Array(SummaryRow));

const toVersion = ({ versionCreatedAt, ...row }: typeof VersionRow.Type): ArtifactVersion => ({
  version: row.version,
  attachmentId: row.attachmentId,
  fileName: row.fileName,
  mimeType: row.mimeType,
  sizeBytes: row.sizeBytes,
  author: row.author,
  note: row.note,
  createdAt: versionCreatedAt,
});

const toSummary = (row: typeof SummaryRow.Type): ArtifactSummary => ({
  id: row.id,
  title: row.title,
  threadId: row.threadId as ThreadId | null,
  projectId: row.projectId as ProjectId | null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  latest: toVersion(row),
  share:
    row.shareVersion === null || row.shareCreatedAt === null || row.shareExpiresAt === null
      ? null
      : {
          version: row.shareVersion,
          createdAt: row.shareCreatedAt,
          expiresAt: row.shareExpiresAt,
        },
});

// A cursor names the last row sent. Ids break ties between changes in the same millisecond.
const CURSOR_SEPARATOR = "~";
const cursorOf = (summary: ArtifactSummary) =>
  `${summary.updatedAt}${CURSOR_SEPARATOR}${summary.id}`;
const parseCursor = (cursor: string) => {
  const at = cursor.indexOf(CURSOR_SEPARATOR);
  return at <= 0 ? null : { updatedAt: cursor.slice(0, at), id: cursor.slice(at + 1) };
};

const DEFAULT_PAGE = 50;

const TEXT_MIME_TYPES: Readonly<Record<string, string>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mmd": "text/vnd.mermaid",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
};

const artifactMimeType = (fileName: string) => {
  const extension = /\.[^./\\]+$/.exec(fileName)?.[0].toLowerCase() ?? "";
  return (
    TEXT_MIME_TYPES[extension] ??
    hostPreviewMimeTypeFromExtension(extension) ??
    Option.getOrElse(Mime.getType(fileName), () => "application/octet-stream")
  );
};

const titleFromFileName = (fileName: string) =>
  fileName
    .replace(/\.[^.]+$/, "")
    .replaceAll(/[-_]+/g, " ")
    .trim()
    .slice(0, ARTIFACT_TITLE_MAX_CHARS)
    .trim() || "Untitled";

const likePattern = (query: string) => `%${query.replaceAll(/[\\%_]/g, String.raw`\$&`)}%`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
  >();
  const changes = yield* PubSub.unbounded<ArtifactChange>();
  const announce = (change: ArtifactChange) => PubSub.publish(changes, change);
  // Each change reads the newest version before it writes the next.
  const writes = yield* Semaphore.make(1);

  const stored =
    (message: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tapError((cause) => Effect.logError(message, { cause })),
        Effect.mapError(() => artifactError("storage", message)),
      );
  const readFailed = stored("Could not read your artifacts.");

  const versionColumns = sql`v.version, v.attachment_id AS "attachmentId",
    v.file_name AS "fileName", v.mime_type AS "mimeType", v.size_bytes AS "sizeBytes",
    v.author, v.note, v.created_at AS "versionCreatedAt"`;
  const summaryColumns = sql`a.id, a.title, a.thread_id AS "threadId",
    a.project_id AS "projectId", a.created_at AS "createdAt", a.updated_at AS "updatedAt",
    s.version AS "shareVersion", s.created_at AS "shareCreatedAt",
    s.expires_at AS "shareExpiresAt", ${versionColumns}`;
  const summarySource = sql`t4_artifacts a
    JOIN t4_artifact_versions v ON v.artifact_id = a.id AND v.version = a.latest_version
    LEFT JOIN t4_artifact_shares s ON s.artifact_id = a.id`;

  const list = Effect.fn("ArtifactStore.list")(function* (input: ArtifactListInput) {
    const limit = Math.min(input.limit ?? DEFAULT_PAGE, ARTIFACT_LIST_MAX);
    const cursor = input.cursor === undefined ? null : parseCursor(input.cursor);
    const filters = [
      sql`1 = 1`,
      ...(input.threadId === undefined ? [] : [sql`a.thread_id = ${input.threadId}`]),
      ...(input.query === undefined
        ? []
        : [
            sql`(a.title LIKE ${likePattern(input.query)} ESCAPE '\\'
              OR v.file_name LIKE ${likePattern(input.query)} ESCAPE '\\')`,
          ]),
      ...(cursor === null ? [] : [sql`(a.updated_at, a.id) < (${cursor.updatedAt}, ${cursor.id})`]),
    ];
    const rows = yield* sql`
      SELECT ${summaryColumns} FROM ${summarySource}
      WHERE ${sql.and(filters)}
      ORDER BY a.updated_at DESC, a.id DESC
      LIMIT ${limit + 1}
    `.pipe(Effect.flatMap(decodeSummaries), readFailed);
    const artifacts = rows.slice(0, limit).map(toSummary);
    const last = artifacts.at(-1);
    return {
      artifacts,
      nextCursor: rows.length > limit && last !== undefined ? cursorOf(last) : null,
    } satisfies ArtifactList;
  });

  const find = Effect.fn("ArtifactStore.find")(function* (id: ArtifactId) {
    const [row] = yield* sql`
      SELECT ${summaryColumns} FROM ${summarySource} WHERE a.id = ${id}
    `.pipe(Effect.flatMap(decodeSummaries), readFailed);
    if (row === undefined) return null;
    const versions = yield* sql`
      SELECT ${versionColumns} FROM t4_artifact_versions v
      WHERE v.artifact_id = ${id} ORDER BY v.version DESC
    `.pipe(Effect.flatMap(decodeVersions), readFailed);
    return { ...toSummary(row), versions: versions.map(toVersion) } satisfies Artifact;
  });

  const get = Effect.fn("ArtifactStore.get")(function* (id: ArtifactId) {
    const artifact = yield* find(id);
    return artifact ?? (yield* artifactError("not_found", "That artifact no longer exists."));
  });

  const storedPath = (attachmentId: string) =>
    resolveAttachmentPathById({ attachmentsDir, attachmentId });

  const removeStored = (attachmentId: string) => {
    const target = storedPath(attachmentId);
    return target === null
      ? Effect.void
      : removeAttachmentFiles(fileSystem, target).pipe(Effect.ignore({ log: true }));
  };

  const filePath = Effect.fn("ArtifactStore.filePath")(function* (version: ArtifactVersion) {
    return (
      storedPath(version.attachmentId) ??
      (yield* artifactError("not_found", "The file for this version is missing."))
    );
  });

  const readText = Effect.fn("ArtifactStore.readText")(function* (version: ArtifactVersion) {
    return yield* fileSystem
      .readFileString(yield* filePath(version))
      .pipe(stored("Could not read the file for this version."));
  });

  const writeBytes = Effect.fn("ArtifactStore.writeBytes")(function* (
    fileName: string,
    bytes: Uint8Array,
  ) {
    const extension = attachmentFileExtension(fileName);
    const attachmentId = createAttachmentId(ATTACHMENT_PREFIX, extension);
    const target =
      attachmentId === null
        ? null
        : resolveAttachmentRelativePath({
            attachmentsDir,
            relativePath: `${attachmentId}${extension}`,
          });
    if (attachmentId === null || target === null) {
      return yield* artifactError("invalid", "That file name cannot be stored.");
    }
    yield* fileSystem
      .makeDirectory(attachmentsDir, { recursive: true })
      .pipe(
        Effect.andThen(fileSystem.writeFile(target, bytes)),
        stored("Could not save the artifact. Check that the disk is not full."),
      );
    return { attachmentId, target };
  });

  interface NewVersion {
    readonly attachmentId: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly author: ArtifactVersion["author"];
    readonly note: string | null;
    readonly editId?: string | undefined;
  }

  const insertVersion = (id: ArtifactId, version: number, now: string, next: NewVersion) => sql`
    INSERT INTO t4_artifact_versions
      (artifact_id, version, attachment_id, file_name, mime_type, size_bytes, sha256, author,
       note, edit_id, created_at)
    VALUES (${id}, ${version}, ${next.attachmentId}, ${next.fileName}, ${next.mimeType},
      ${next.sizeBytes}, ${next.sha256}, ${next.author}, ${next.note}, ${next.editId ?? null},
      ${now})
  `;

  const replaceVersion = (id: ArtifactId, version: number, now: string, next: NewVersion) => sql`
    UPDATE t4_artifact_versions
    SET attachment_id = ${next.attachmentId}, size_bytes = ${next.sizeBytes},
      sha256 = ${next.sha256}, created_at = ${now}
    WHERE artifact_id = ${id} AND version = ${version}
  `;

  /**
   * Stores `next` after the newest version, or in its place when it is more of the same edit. The
   * caller holds the write lock.
   */
  const append = Effect.fn("ArtifactStore.append")(function* (
    current: Artifact,
    next: NewVersion,
    options: { readonly title?: string | undefined; readonly sameEdit?: boolean } = {},
  ) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const version = current.latest.version + (options.sameEdit ? 0 : 1);
    yield* sql
      .withTransaction(
        (options.sameEdit ? replaceVersion : insertVersion)(current.id, version, now, next).pipe(
          Effect.andThen(sql`
            UPDATE t4_artifacts
            SET latest_version = ${version}, updated_at = ${now},
              title = ${options.title ?? current.title}
            WHERE id = ${current.id}
          `),
        ),
      )
      .pipe(stored("Could not save the new version."));
    yield* announce({
      artifactId: current.id,
      threadId: current.threadId,
      kind: next.author === "agent" ? "published" : "edited",
    });
    return yield* get(current.id);
  });

  const digestOf = (bytes: Uint8Array) =>
    digest
      .digest(Digest.sha256, bytes)
      .pipe(Effect.map(Hex.encode), stored("Could not save the artifact."));

  const latestState = (artifact: Artifact) =>
    sql<{ readonly sha256: string; readonly editId: string | null }>`
      SELECT sha256, edit_id AS "editId" FROM t4_artifact_versions
      WHERE artifact_id = ${artifact.id} AND version = ${artifact.latest.version}
    `.pipe(
      Effect.map((rows) => rows[0]),
      readFailed,
    );

  /** The artifact this publish adds to: the one it names, or this file's from the same thread. */
  const publishTarget = Effect.fn("ArtifactStore.publishTarget")(function* (
    input: ArtifactPublishInput,
  ) {
    if (input.artifactId !== undefined) return yield* get(input.artifactId);
    if (input.sourcePath === undefined) return null;
    const [row] = yield* sql<{ readonly id: ArtifactId }>`
      SELECT id FROM t4_artifacts
      WHERE thread_id = ${input.threadId} AND source_path = ${input.sourcePath}
      ORDER BY updated_at DESC LIMIT 1
    `.pipe(readFailed);
    return row === undefined ? null : yield* find(row.id);
  });

  const publish = Effect.fn("ArtifactStore.publish")(function* (
    input: ArtifactPublishInput,
  ): Effect.fn.Return<Omit<ArtifactPublished, "missing">, ArtifactError> {
    if (input.bytes.byteLength === 0) {
      return yield* artifactError("invalid", "The file is empty.");
    }
    if (input.bytes.byteLength > ARTIFACT_MAX_BYTES) {
      return yield* artifactError(
        "invalid",
        `The file is over ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB, the most an artifact can hold.`,
      );
    }
    const fileName = path.basename(input.fileName);
    const sha256 = yield* digestOf(input.bytes);
    return yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* publishTarget(input);
        if (current !== null) {
          const { latest } = current;
          const unseenEdit = latest.author === "user" && input.baseVersion !== latest.version;
          const outdated = input.baseVersion !== undefined && input.baseVersion < latest.version;
          if (input.author === "agent" && (unseenEdit || outdated)) {
            return yield* artifactError(
              "conflict",
              `${latest.author === "user" ? "The user edited this artifact" : "This artifact changed"}: it is now version ${latest.version}. Read that version, keep its changes in yours, then publish with baseVersion ${latest.version}.`,
            );
          }
          if ((yield* latestState(current))?.sha256 === sha256 && latest.fileName === fileName) {
            const renamed = input.title !== undefined && input.title !== current.title;
            return {
              artifact: renamed
                ? yield* setTitle({ artifactId: current.id, title: input.title })
                : current,
              outcome: "unchanged" as const,
            };
          }
        }
        const file = yield* writeBytes(fileName, input.bytes);
        const next: NewVersion = {
          attachmentId: file.attachmentId,
          fileName,
          mimeType: artifactMimeType(fileName),
          sizeBytes: input.bytes.byteLength,
          sha256,
          author: input.author,
          note: input.note ?? null,
        };
        const artifact = yield* (
          current === null ? create(input, next) : append(current, next, { title: input.title })
        ).pipe(
          Effect.onError(() => removeAttachmentFiles(fileSystem, file.target).pipe(Effect.ignore)),
        );
        return {
          artifact,
          outcome: current === null ? ("created" as const) : ("updated" as const),
        };
      }),
    );
  });

  const publishText: ArtifactStore["Service"]["publishText"] = ({ content, ...input }) =>
    publish({ ...input, bytes: new TextEncoder().encode(content) }).pipe(
      Effect.map((published) => ({ ...published, missing: [] })),
    );

  const publishFile: ArtifactStore["Service"]["publishFile"] = Effect.fn(
    "ArtifactStore.publishFile",
  )(function* ({ path: filePath, root, confined, ...input }) {
    const { missing, ...source } = yield* readArtifactSource({
      path: filePath,
      root,
      confined,
    }).pipe(Effect.provideContext(services));
    return { ...(yield* publish({ ...input, ...source })), missing };
  });

  const create = Effect.fn("ArtifactStore.create")(function* (
    input: ArtifactPublishInput,
    next: NewVersion,
  ) {
    const id = ArtifactId.make(yield* random.uuidV4().pipe(stored("Could not save the artifact.")));
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql
      .withTransaction(
        sql`
          INSERT INTO t4_artifacts
            (id, title, thread_id, project_id, source_path, latest_version, created_at, updated_at)
          VALUES (${id}, ${input.title ?? titleFromFileName(next.fileName)}, ${input.threadId},
            ${input.projectId}, ${input.sourcePath ?? null}, 1, ${now}, ${now})
        `.pipe(Effect.andThen(insertVersion(id, 1, now, next))),
      )
      .pipe(stored("Could not save the artifact."));
    yield* announce({
      artifactId: id,
      threadId: input.threadId,
      kind: input.author === "agent" ? "published" : "edited",
    });
    return yield* get(id);
  });

  /** A finished upload. Only a pending one counts, so an id from a chat cannot be moved here. */
  const readUpload = Effect.fn("ArtifactStore.readUpload")(function* (uploadId: string) {
    const target =
      parseThreadSegmentFromAttachmentId(uploadId) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ? storedPath(uploadId)
        : null;
    if (target === null) {
      return yield* artifactError("invalid", "The upload expired. Try saving again.");
    }
    const { size } = yield* fileSystem.stat(target).pipe(stored("Could not read the upload."));
    if (Number(size) > ARTIFACT_MAX_BYTES) {
      return yield* artifactError(
        "invalid",
        `The file is over ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB, the most an artifact can hold.`,
      );
    }
    return {
      target,
      extension: path.extname(target),
      bytes: yield* fileSystem.readFile(target).pipe(stored("Could not read the upload.")),
    };
  });

  const save = Effect.fn("ArtifactStore.save")(function* (input: ArtifactSaveInput) {
    const upload = input.uploadId === undefined ? null : yield* readUpload(input.uploadId);
    if ((upload === null) === (input.content === undefined)) {
      return yield* artifactError("invalid", "Pass the new text or an upload, not both.");
    }
    const saved = yield* saveBytes(
      input,
      upload?.bytes ?? new TextEncoder().encode(input.content),
      upload?.extension,
    );
    if (upload !== null) {
      yield* removeAttachmentFiles(fileSystem, upload.target).pipe(Effect.ignore({ log: true }));
    }
    return saved;
  });

  const saveBytes = Effect.fn("ArtifactStore.saveBytes")(function* (
    input: ArtifactSaveInput,
    bytes: Uint8Array,
    uploadedExtension: string | undefined,
  ) {
    const sha256 = yield* digestOf(bytes);
    return yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* get(input.artifactId);
        const { latest } = current;
        if (uploadedExtension === undefined && !isTextArtifact(latest)) {
          return yield* artifactError("invalid", "This kind of file cannot be edited as text.");
        }
        const extension = attachmentFileExtension(latest.fileName);
        if (uploadedExtension !== undefined && uploadedExtension !== extension) {
          return yield* artifactError("invalid", `Upload a ${extension} file.`);
        }
        const state = yield* latestState(current);
        // A save whose answer was lost is sent again from its old base; it is still the same edit.
        const sameEdit = input.editId !== undefined && state?.editId === input.editId;
        if (latest.attachmentId !== input.baseAttachmentId && !sameEdit) {
          return yield* new ArtifactError({
            reason: "conflict",
            message: `Version ${latest.version} was published while you were editing.`,
            newest: latest,
          });
        }
        if (state?.sha256 === sha256) return current;
        const file = yield* writeBytes(latest.fileName, bytes);
        const next: NewVersion = {
          attachmentId: file.attachmentId,
          fileName: latest.fileName,
          mimeType: latest.mimeType,
          sizeBytes: bytes.byteLength,
          sha256,
          author: "user",
          note: null,
          editId: input.editId,
        };
        const saved = yield* append(current, next, { sameEdit }).pipe(
          Effect.onError(() => removeAttachmentFiles(fileSystem, file.target).pipe(Effect.ignore)),
        );
        // Only this edit ever pointed at the file it just replaced.
        if (sameEdit) yield* removeStored(latest.attachmentId);
        return saved;
      }),
    );
  });

  const endEdit = Effect.fn("ArtifactStore.endEdit")(function* (id: ArtifactId) {
    return yield* writes.withPermits(1)(
      sql`
        UPDATE t4_artifact_versions SET edit_id = NULL
        WHERE artifact_id = ${id} AND edit_id IS NOT NULL
      `.pipe(readFailed, Effect.andThen(get(id))),
    );
  });

  const restore = Effect.fn("ArtifactStore.restore")(function* (input: ArtifactRestoreInput) {
    return yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* get(input.artifactId);
        if (input.version === current.latest.version) return current;
        const [old] = yield* sql<NewVersion>`
          SELECT attachment_id AS "attachmentId", file_name AS "fileName",
            mime_type AS "mimeType", size_bytes AS "sizeBytes", sha256
          FROM t4_artifact_versions
          WHERE artifact_id = ${input.artifactId} AND version = ${input.version}
        `.pipe(readFailed);
        if (old === undefined) {
          return yield* artifactError("not_found", "That version no longer exists.");
        }
        // Both versions name the same stored file, so restoring uses no more disk.
        return yield* append(current, {
          ...old,
          author: "user",
          note: `Restored version ${input.version}`,
        });
      }),
    );
  });

  const setTitle = Effect.fn("ArtifactStore.setTitle")(function* (input: ArtifactRenameInput) {
    yield* sql`UPDATE t4_artifacts SET title = ${input.title} WHERE id = ${input.artifactId}`.pipe(
      stored("Could not rename the artifact."),
    );
    const artifact = yield* get(input.artifactId);
    yield* announce({
      artifactId: artifact.id,
      threadId: artifact.threadId,
      kind: "edited",
    });
    return artifact;
  });

  const rename = (input: ArtifactRenameInput) => writes.withPermits(1)(setTitle(input));

  const findShare: ArtifactStore["Service"]["findShare"] = Effect.fn("ArtifactStore.findShare")(
    function* (match) {
      const [row] = yield* sql<StoredArtifactShare & { readonly artifactId: ArtifactId }>`
        SELECT artifact_id AS "artifactId", share_id AS "shareId", host, title, version,
          created_at AS "createdAt", expires_at AS "expiresAt"
        FROM t4_artifact_shares
        WHERE ${"shareId" in match ? sql`share_id = ${match.shareId}` : sql`artifact_id = ${match.artifactId}`}
      `.pipe(readFailed);
      return row ?? null;
    },
  );

  const setShare: ArtifactStore["Service"]["setShare"] = Effect.fn("ArtifactStore.setShare")(
    function* (id, share) {
      return yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const { threadId } = yield* get(id);
          yield* (
            share === null
              ? sql`DELETE FROM t4_artifact_shares WHERE artifact_id = ${id}`
              : sql`
                  INSERT OR REPLACE INTO t4_artifact_shares
                    (artifact_id, share_id, host, title, version, created_at, expires_at)
                  VALUES (${id}, ${share.shareId}, ${share.host}, ${share.title},
                    ${share.version}, ${share.createdAt}, ${share.expiresAt})
                `
          ).pipe(stored("Could not change the share link."));
          yield* announce({ artifactId: id, threadId, kind: "edited" });
          return yield* get(id);
        }),
      );
    },
  );

  const remove = Effect.fn("ArtifactStore.remove")(function* (id: ArtifactId) {
    return yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const artifact = yield* find(id);
        if (artifact === null) return false;
        yield* sql
          .withTransaction(
            sql`DELETE FROM t4_artifact_shares WHERE artifact_id = ${id}`.pipe(
              Effect.andThen(sql`DELETE FROM t4_artifact_versions WHERE artifact_id = ${id}`),
              Effect.andThen(sql`DELETE FROM t4_artifacts WHERE id = ${id}`),
            ),
          )
          .pipe(stored("Could not delete the artifact."));
        yield* Effect.forEach(
          new Set(artifact.versions.map((version) => version.attachmentId)),
          removeStored,
          { discard: true },
        );
        yield* announce({
          artifactId: id,
          threadId: artifact.threadId,
          kind: "removed",
        });
        return true;
      }),
    );
  });

  return ArtifactStore.of({
    list,
    get,
    publishText,
    publishFile,
    save,
    endEdit,
    restore,
    rename,
    findShare,
    setShare,
    remove,
    changes: Stream.fromPubSub(changes),
    filePath,
    readText,
  });
});

export const layer = Layer.effect(ArtifactStore, make);
