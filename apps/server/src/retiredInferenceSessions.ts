// @effect-diagnostics nodeBuiltinImport:off -- Cross-volume publication needs bounded streaming verification and the raw EXDEV code.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";

import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "./config.ts";
import { makeClaudeContinuationGroupKey } from "./provider/Drivers/ClaudeHome.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";

const retiredInferenceRoute = /^(?:pool_claudeAgent|inference_claudeAgent_[a-f0-9]{16})$/;
const transcriptName = /^([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\.jsonl$/i;

class TranscriptPublicationError extends Schema.TaggedError<
  TranscriptPublicationError,
  { readonly brand: unique symbol }
>()("TranscriptPublicationError", { cause: Schema.Defect() }) {}

const publishTranscript = Effect.fn("retiredInference.publishTranscript")(function* (
  source: string,
  destination: string,
) {
  const path = yield* Path.Path;
  return yield* Effect.tryPromise({
    try: async (signal) => {
      // A hard link publishes atomically without rename's overwrite behavior, leaving the source
      // in place until SQLite commits. Across devices, publish a verified staging file instead.
      try {
        await NodeFSP.link(source, destination);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          const [from, to] = await Promise.all([
            NodeFSP.lstat(source, { bigint: true }),
            NodeFSP.lstat(destination, { bigint: true }),
          ]);
          return from.isFile() && to.isFile() && from.dev === to.dev && from.ino === to.ino;
        }
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      }
      const staging = await NodeFSP.mkdtemp(path.join(path.dirname(destination), ".t3-adopt-"));
      try {
        const partial = path.join(staging, "transcript");
        const expected = NodeCrypto.createHash("sha256");
        await NodeStreamPromises.pipeline(
          NodeFS.createReadStream(source, { signal }),
          async function* (chunks: AsyncIterable<Buffer>) {
            for await (const chunk of chunks) {
              expected.update(chunk);
              yield chunk;
            }
          },
          NodeFS.createWriteStream(partial, { flags: "wx", mode: 0o600, signal }),
          { signal },
        );
        const actual = NodeCrypto.createHash("sha256");
        for await (const chunk of NodeFS.createReadStream(partial, { signal }))
          actual.update(chunk);
        if (expected.digest("hex") !== actual.digest("hex")) return false;
        signal.throwIfAborted();
        try {
          await NodeFSP.link(partial, destination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
          throw error;
        }
        return true;
      } finally {
        await NodeFSP.rm(staging, { recursive: true, force: true });
      }
    },
    catch: (cause) => new TranscriptPublicationError({ cause }),
  });
});

const adopt = Effect.fn("retiredInference.adoptClaudeSessions")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const retiredInferenceRoot = path.join(stateDir, "providers", "inference");
  const stat = (entry: string) =>
    fs.lstat(entry).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
  if ((yield* stat(retiredInferenceRoot))?.type !== "Directory") return;

  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sql = yield* SqlClient.SqlClient;
  const counts = { adopted: 0, records: 0, collisions: 0, failed: 0, timedOut: false };
  const noteFailure = Effect.sync(() => {
    counts.failed++;
  });
  const directories = (parent: string) =>
    fs.readDirectory(parent).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );

  const sessionsInHome = Effect.fn("retiredInference.sessionsInHome")(function* (
    sourceInstance: string,
    instanceId: ProviderInstanceId,
    sourceKey: string,
    continuationKey: string,
  ) {
    const instancePath = "$.providerInstanceId";
    const keyPath = "$.nativeMetadata.continuationKey";
    const matches = sql`
      ((json_extract(payload_json, ${instancePath}) = ${sourceInstance}
          AND json_extract(payload_json, ${keyPath}) IS NULL)
        OR (json_extract(payload_json, ${instancePath}) IN (${sourceInstance}, ${instanceId})
          AND json_extract(payload_json, ${keyPath}) = ${sourceKey}))`;
    const rows = yield* sql<{
      readonly id: string;
      readonly thread_id: string | null;
      readonly native_id: string;
    }>`
      SELECT provider_thread_id AS id, thread_id,
        json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id
      FROM orchestration_v2_projection_provider_threads
      WHERE provider_instance_id IN (${sourceInstance}, ${instanceId}) AND driver = 'claudeAgent'
        AND json_valid(payload_json)
        AND json_extract(payload_json, '$.nativeThreadRef.driver') = 'claudeAgent'
        AND ${matches}
    `;
    const bindings = Map.groupBy(rows, (row) => row.native_id);
    const updated = sql`json_set(payload_json, ${instancePath}, ${instanceId}, '$.nativeMetadata',
      json_set(COALESCE(NULLIF(json_extract(payload_json, '$.nativeMetadata'), 'null'), '{}'),
        '$.continuationKey', ${continuationKey}))`;

    return (nativeId: string) => {
      const rows = bindings.get(nativeId);
      if (rows === undefined) return Effect.succeed(0);
      const matchesNativeId = sql`json_extract(payload_json, '$.nativeThreadRef.nativeId') = ${nativeId}`;
      return sql.withTransaction(
        Effect.gen(function* () {
          let count = 0;
          for (const row of rows) {
            const changed = yield* sql`
            UPDATE orchestration_v2_projection_provider_threads
            SET provider = ${instanceId}, provider_instance_id = ${instanceId}, payload_json = ${updated}
            WHERE provider_thread_id = ${row.id} AND ${matchesNativeId} AND ${matches}
            RETURNING provider_thread_id
          `;
            if (changed.length === 0) continue;
            count++;
            if (row.thread_id === null) continue;
            yield* sql`
            UPDATE orchestration_events
            SET payload_json = ${updated},
              metadata_json = json_set(metadata_json, ${instancePath}, ${instanceId})
            WHERE application_event_version = 2 AND aggregate_kind = 'thread'
              AND stream_id = ${row.thread_id} AND event_type = 'provider-thread.updated'
              AND json_extract(payload_json, '$.id') = ${row.id}
              AND ${matchesNativeId} AND ${matches}
          `;
          }
          return count;
        }),
      );
    };
  });

  return yield* Effect.gen(function* () {
    for (const name of yield* directories(retiredInferenceRoot)) {
      yield* Effect.gen(function* () {
        const sourceHome = path.join(retiredInferenceRoot, name);
        if ((yield* fs.lstat(sourceHome)).type !== "Directory") return;
        const instanceId = ProviderInstanceId.make(
          retiredInferenceRoute.test(name) ? "claudeAgent" : name,
        );
        const instance = yield* registry.getInstance(instanceId);
        if (instance?.driverKind !== "claudeAgent" || instance.nativeSessionHome === undefined)
          return;
        const destinationHome = instance.nativeSessionHome;
        const sourceKey = yield* makeClaudeContinuationGroupKey({ homePath: sourceHome });
        const { continuationKey } = instance.continuationIdentity;
        if (sourceKey === continuationKey) return;
        const projects = path.join(sourceHome, "projects");
        if ((yield* stat(projects))?.type !== "Directory") return;
        const destinationProjects = path.join(destinationHome, "projects");
        const updateRecords = yield* sessionsInHome(name, instanceId, sourceKey, continuationKey);
        for (const project of yield* directories(projects)) {
          yield* Effect.gen(function* () {
            const from = path.join(projects, project);
            if ((yield* fs.lstat(from)).type !== "Directory") return;
            for (const entry of yield* directories(from)) {
              const nativeId = transcriptName.exec(entry)?.[1];
              if (nativeId === undefined) continue;
              yield* Effect.gen(function* () {
                const source = path.join(from, entry);
                if ((yield* fs.lstat(source)).type !== "File") return;
                const to = path.join(destinationProjects, project);
                const destination = path.join(to, entry);
                yield* fs.makeDirectory(destinationProjects, { recursive: true, mode: 0o700 });
                if ((yield* fs.lstat(destinationProjects)).type !== "Directory") return;
                yield* fs.makeDirectory(to, { recursive: true, mode: 0o700 });
                if ((yield* fs.lstat(to)).type !== "Directory") return;
                if (!(yield* publishTranscript(source, destination))) {
                  counts.collisions++;
                  return;
                }
                counts.records += yield* updateRecords(nativeId);
                counts.adopted++;
                yield* fs.remove(source);
              }).pipe(Effect.catchCause(() => noteFailure));
            }
          }).pipe(Effect.catchCause(() => noteFailure));
        }
      }).pipe(Effect.catchCause(() => noteFailure));
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "2 seconds",
      orElse: () =>
        Effect.sync(() => {
          counts.timedOut = true;
        }),
    }),
    Effect.catchCause(() => noteFailure),
    Effect.andThen(
      Effect.suspend(() =>
        counts.adopted + counts.collisions + counts.failed > 0 || counts.timedOut
          ? Effect.logInfo("Retired inference session adoption finished.", counts)
          : Effect.void,
      ),
    ),
  );
});

export const adoptSessions = adopt().pipe(
  Effect.catchCause(() => Effect.logWarning("Could not scan retired inference sessions.")),
);
