import {
  ReadMap,
  ReadingPathConflict,
  ReadingPathInvalid,
  ReadingVersion,
  type ReadingMarkInput,
  type ReadingFileQuery,
  type ReadingPathSnapshot,
  type ReadingTarget,
} from "@t3tools/contracts/pipelineReadingPath";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { readingPathBuilder } from "./diffBuilder.ts";

const decodeVersion = Schema.decodeEffect(Schema.fromJsonString(ReadingVersion));
const ReadJson = Schema.fromJsonString(ReadMap);
const decodeRead = Schema.decodeEffect(ReadJson);
const encodeRead = Schema.encodeEffect(ReadJson);
const encodeVersion = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      builder: Schema.String,
      version: ReadingVersion,
      headFiles: Schema.Record(Schema.String, Schema.String),
    }),
  ),
);

interface Row {
  readonly key: string;
  readonly title: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly observedSha: string;
  readonly sha: string;
  readonly builder: string | null;
  readonly versionJson: string;
  readonly readJson: string;
}

export const makeStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = sql`
    target_key AS key, title, base_ref AS baseRef, head_ref AS headRef, head_sha AS headSha,
    observed_sha AS observedSha, json_extract(version_json, '$.version.sha') AS sha,
    json_extract(version_json, '$.builder') AS builder,
    version_json -> '$.version' AS versionJson, read_json AS readJson
  `;

  const get = Effect.fn("ReadingPathStore.get")(function* (key: string) {
    const [row] =
      yield* sql<Row>`SELECT ${columns} FROM pipeline_reading_paths WHERE target_key = ${key}`;
    return row;
  });

  const view = Effect.fn("ReadingPathStore.view")(function* (row: Row, observedVersion?: string) {
    return {
      targetKey: row.key,
      title: row.title,
      baseRef: row.baseRef,
      headRef: row.headRef,
      headSha: row.headSha,
      observedSha: row.observedSha,
      diffBehind:
        row.observedSha !== row.headSha ||
        (observedVersion !== undefined && row.sha !== observedVersion),
      version: yield* decodeVersion(row.versionJson),
      read: yield* decodeRead(row.readJson),
    } satisfies ReadingPathSnapshot;
  });

  const observe = Effect.fn("ReadingPathStore.observe")(function* (row: Row, head: string) {
    if (row.observedSha === head) return row;
    const [saved] = yield* sql<Row>`
      UPDATE pipeline_reading_paths SET observed_sha = ${head}
      WHERE target_key = ${row.key} AND observed_sha = ${row.observedSha}
        AND json_extract(version_json, '$.version.sha') = ${row.sha}
      RETURNING ${columns}
    `;
    return saved ?? row;
  });

  const save = Effect.fn("ReadingPathStore.save")(function* (
    input: {
      readonly key: string;
      readonly title: string;
      readonly target: ReadingTarget;
      readonly repoPath: string | null;
      readonly baseRef: string;
      readonly headRef: string;
      readonly headSha: string;
      readonly version: ReadingVersion;
      readonly headFiles: Readonly<Record<string, string>>;
    },
    current: Row | undefined,
  ) {
    const { key, title, target, repoPath, baseRef, headRef, headSha, version, headFiles } = input;
    const now = DateTime.formatIso(yield* DateTime.now);
    const json = yield* encodeVersion({ builder: readingPathBuilder, version, headFiles });
    const repoSlug = target.kind === "pr" ? target.repoSlug : null;
    const pullNumber = target.kind === "pr" ? target.pullNumber : null;
    const [saved] = yield* sql<Row>`
      INSERT INTO pipeline_reading_paths (
        target_key, kind, title, project_id, repo_path, repo_slug, pull_number,
        base_ref, head_ref, head_sha, observed_sha, version_json, created_at, updated_at
      ) VALUES (
        ${key}, ${target.kind}, ${title}, ${target.projectId ?? null}, ${repoPath}, ${repoSlug}, ${pullNumber},
        ${baseRef}, ${headRef}, ${headSha}, ${headSha}, ${json}, ${now}, ${now}
      )
      ON CONFLICT (target_key) DO UPDATE SET
        title = excluded.title, project_id = excluded.project_id, repo_path = excluded.repo_path,
        base_ref = excluded.base_ref, head_ref = excluded.head_ref, head_sha = excluded.head_sha,
        observed_sha = excluded.observed_sha, version_json = excluded.version_json, updated_at = excluded.updated_at
      WHERE json_extract(pipeline_reading_paths.version_json, '$.version.sha') = ${current?.sha ?? null}
        AND pipeline_reading_paths.observed_sha = ${current?.observedSha ?? null}
      RETURNING ${columns}
    `;
    if (saved) return yield* view(saved);
    const concurrent = yield* get(key);
    if (concurrent?.sha === version.sha) return yield* view(concurrent, version.sha);
    return yield* new ReadingPathConflict();
  });

  const markRead = Effect.fn("ReadingPathStore.markRead")(function* (
    input: typeof ReadingMarkInput.Type,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const row = yield* get(input.targetKey);
        if (!row || row.sha !== input.sha) return yield* new ReadingPathConflict();
        const version = yield* decodeVersion(row.versionJson);
        const read = { ...(yield* decodeRead(row.readJson)) };
        for (const id of input.nodeIds) {
          const node = version.nodes[id];
          if (!node || node.change === "context")
            return yield* new ReadingPathInvalid({ code: "node" });
          if (input.read) read[id] = node.rev;
          else delete read[id];
        }
        const readJson = yield* encodeRead(read);
        const updated = yield* sql`
        UPDATE pipeline_reading_paths SET read_json = ${readJson}
        WHERE target_key = ${input.targetKey} AND json_extract(version_json, '$.version.sha') = ${input.sha}
          AND read_json = ${row.readJson}
        RETURNING target_key
      `;
        return updated.length ? read : yield* new ReadingPathConflict();
      }),
    );
  });

  const file = Effect.fn("ReadingPathStore.file")(function* (input: typeof ReadingFileQuery.Type) {
    const [row] = yield* sql<{ versionJson: string; head: string | null }>`
      SELECT version_json -> '$.version' AS versionJson,
        (SELECT value FROM json_each(version_json, '$.headFiles') WHERE key = ${input.path}) AS head
      FROM pipeline_reading_paths
      WHERE target_key = ${input.targetKey} AND json_extract(version_json, '$.version.sha') = ${input.sha}
    `;
    if (!row) return yield* new ReadingPathConflict();
    return { version: yield* decodeVersion(row.versionJson), head: row.head };
  });

  return { get, view, observe, save, markRead, file };
});
