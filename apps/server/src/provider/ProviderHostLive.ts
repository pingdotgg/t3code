import type { ProjectId, ProviderThreadId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { isImportedNativeBinding } from "@t3tools/provider-core/server/IdAllocator";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import { isOtherServerOnBaseDir } from "../serverOwnership.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DocumentText from "./DocumentText.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";

export const queuedNativeSessionRuns = Effect.fn("ProviderHost.queuedNativeSessionRuns")(function* (
  sql: SqlClient.SqlClient,
  instanceId: ProviderInstanceId,
  nativeId: string,
) {
  const rows = yield* sql<{ id: RunId }>`
    SELECT run.run_id AS id FROM orchestration_v2_projection_provider_threads AS binding
    JOIN orchestration_v2_projection_threads AS thread ON thread.active_provider_thread_id = binding.provider_thread_id
    JOIN orchestration_v2_projection_runs AS run ON run.thread_id = thread.thread_id
    WHERE binding.provider_instance_id = ${instanceId} AND json_extract(binding.payload_json,'$.nativeThreadRef.nativeId') = ${nativeId}
      AND thread.deleted_at IS NULL AND run.status = 'queued'
  `.pipe(Effect.orElseSucceed(() => null));
  return rows?.map((row) => row.id) ?? null;
});

export const nativeSessionExtraRoots = Effect.fn("ProviderHost.nativeSessionExtraRoots")(
  function* (
    sql: SqlClient.SqlClient,
    forThread: WorkspaceFolders.WorkspaceFolders["Service"]["forThread"],
    instanceId: ProviderInstanceId,
    nativeId: string,
    threadId?: ThreadId,
  ) {
    const [thread] = yield* sql<{ projectId: ProjectId; worktreePath: string | null }>`
    SELECT thread.project_id AS projectId, json_extract(thread.payload_json,'$.worktreePath') AS worktreePath
    FROM orchestration_v2_projection_provider_threads AS binding
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = binding.thread_id
    WHERE binding.provider_instance_id = ${instanceId} AND json_extract(binding.payload_json,'$.nativeThreadRef.nativeId') = ${nativeId}
      AND thread.deleted_at IS NULL
      ${threadId === undefined ? sql`` : sql`AND thread.thread_id = ${threadId}`}
    ORDER BY (binding.provider_thread_id = thread.active_provider_thread_id) DESC, thread.updated_at DESC, binding.provider_thread_id
    LIMIT 1`;
    return thread ? (yield* forThread(thread)).extraRoots : null;
  },
  Effect.orElseSucceed(() => null),
);

export const layer = Layer.effect(
  ProviderHost.ProviderHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const digest = yield* Digest.Digest;
    const fileSystem = yield* FileSystem.FileSystem;
    // Optional so standalone provider layers in tests probe at once.
    const lifecycleEvents = yield* Effect.serviceOption(
      ServerLifecycleEvents.ServerLifecycleEvents,
    );
    // Optional so hosts built without the preview layer still construct.
    const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
    // Optional like the services above; without it the bundled policy still applies.
    const manifest = yield* Effect.serviceOption(ModelManifest.ModelManifest);
    const viewers = yield* Effect.serviceOption(ThreadViewers.ThreadViewers);
    const database = yield* Effect.serviceOption(SqlClient.SqlClient);
    const folders = yield* Effect.serviceOption(WorkspaceFolders.WorkspaceFolders);
    const currentManifest = Option.match(manifest, {
      onNone: () => Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      onSome: (service) => service.current,
    });
    return ProviderHost.ProviderHost.of({
      ...(Option.isSome(database) && Option.isSome(folders)
        ? {
            nativeSessionExtraRoots: (instanceId, nativeId, threadId) =>
              nativeSessionExtraRoots(
                database.value,
                folders.value.forThread,
                instanceId,
                nativeId,
                threadId,
              ),
          }
        : {}),
      ...(Option.isSome(database)
        ? {
            queuedNativeSessionRuns: (instanceId, nativeId) =>
              queuedNativeSessionRuns(database.value, instanceId, nativeId),
          }
        : {}),
      ...(Option.isSome(viewers) && Option.isSome(database)
        ? {
            viewedNativeSessions: Effect.fn("ProviderHost.viewedNativeSessions")(
              function* (instanceId) {
                const ids = viewers.value.viewedThreadIds();
                if (!ids.length) return [];
                const sql = database.value;
                const rows = yield* sql<{
                  readonly nativeId: string;
                  readonly cwd: string;
                  readonly threadId: ThreadId;
                  readonly bindingId: ProviderThreadId;
                  readonly driver: ProviderDriverKind;
                }>`
          SELECT json_extract(binding.payload_json,'$.nativeThreadRef.nativeId') AS nativeId,
            thread.thread_id AS threadId, binding.provider_thread_id AS bindingId, json_extract(binding.payload_json,'$.driver') AS driver,
            coalesce(json_extract(thread.payload_json,'$.worktreePath'), project.workspace_root) AS cwd
          FROM orchestration_v2_projection_threads AS thread
          JOIN orchestration_v2_projection_provider_threads AS binding ON binding.provider_thread_id = thread.active_provider_thread_id
          JOIN projection_projects AS project ON project.project_id = thread.project_id
          WHERE thread.thread_id IN ${sql.in(ids)} AND thread.deleted_at IS NULL
            AND binding.provider_instance_id = ${instanceId} AND nativeId IS NOT NULL
            AND json_extract(thread.payload_json,'$.historyOrigin') = 'v1_import'
        `.pipe(Effect.orElseSucceed(() => null));
                return rows === null
                  ? null
                  : rows.filter((row) =>
                      isImportedNativeBinding(
                        row.bindingId,
                        row.threadId,
                        row.driver,
                        instanceId,
                        row.nativeId,
                      ),
                    );
              },
            ),
          }
        : {}),
      compatibility: Effect.fn("ProviderHost.compatibility")(function* (driver, version) {
        return ModelManifest.providerCompatibility(yield* currentManifest, driver, version);
      }),
      paths: {
        cwd: config.cwd,
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        providerStatusCacheDir: config.providerStatusCacheDir,
        attachmentsDir: config.attachmentsDir,
      },
      settings: {
        get: serverSettings.getSettings,
        withSnapshot: serverSettings.withSettingsSnapshot,
        changes: serverSettings.streamChanges,
        subscribe: serverSettings.subscribeChanges,
      },
      shouldRunBackgroundWork: backgroundPolicy.shouldRunScopeWork,
      isBaseDirShared: Effect.sync(() => isOtherServerOnBaseDir(config.baseDir, config.stateDir)),
      ...Option.match(lifecycleEvents, {
        onNone: () => ({}),
        onSome: (events) => ({ awaitServerReady: events.awaitReady }),
      }),
      ...Option.match(portDiscovery, {
        onNone: () => ({}),
        onSome: (discovery) => ({ trackAgent: discovery.trackAgent }),
      }),
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment }),
      // DocumentText owns the path-resolution span.
      resolveExtractedTextPath: Effect.fnUntraced(
        function* (path) {
          return yield* DocumentText.resolveExtractedTextPath(path);
        },
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ),
      credentials: Effect.fn("ProviderHost.credentials")(function (namespace, bindingId) {
        return ProviderCredentialStore.make(namespace, bindingId).pipe(
          Effect.map((store) => ({
            binding: store.binding,
            get: store.get.pipe(
              Effect.mapError((cause) => new ProviderCredentialError({ operation: "get", cause })),
            ),
            set: (credentials: Uint8Array) =>
              store
                .set(credentials)
                .pipe(
                  Effect.mapError(
                    (cause) => new ProviderCredentialError({ operation: "set", cause }),
                  ),
                ),
            remove: store.remove.pipe(
              Effect.mapError(
                (cause) => new ProviderCredentialError({ operation: "remove", cause }),
              ),
            ),
          })),
          Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
          Effect.provideService(Digest.Digest, digest),
        );
      }),
    });
  }),
);
