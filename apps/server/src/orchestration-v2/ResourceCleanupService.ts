import { ThreadId, type ProjectId, type ProviderInstanceId } from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  parseAttachmentFileExtension,
  removeAttachmentFiles,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";

export class ResourceCleanupError extends Schema.TaggedError<ResourceCleanupError>()(
  "ResourceCleanupError",
  {
    operation: Schema.Literals(["terminal", "preview", "device", "attachment", "scheduled-tasks"]),
    threadId: Schema.optional(Schema.String),
    attachmentId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export class ResourceCleanupService extends Context.Reference<{
  readonly cleanupScheduledTasks: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupTerminals: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupPreviews: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  /** Releases the thread's device claims, as `device_close` does; the devices stay booted. */
  readonly cleanupDevices: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupAttachments: (
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, ResourceCleanupError>;
  /** Best effort: a session the provider cannot delete stays, and the thread deletion still completes. */
  readonly deleteNativeSessions: (input: NativeSessionDeletion) => Effect.Effect<void>;
}>("t3/orchestration-v2/ResourceCleanupService", {
  defaultValue: () => ({
    cleanupScheduledTasks: () => Effect.void,
    cleanupTerminals: () => Effect.void,
    cleanupPreviews: () => Effect.void,
    cleanupDevices: () => Effect.void,
    cleanupAttachments: () => Effect.void,
    deleteNativeSessions: () => Effect.void,
  }),
}) {}

export interface NativeSessionDeletion {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly sessions: ReadonlyArray<{
    readonly providerInstanceId: ProviderInstanceId;
    readonly nativeThreadId: string;
  }>;
}

export const layer = Layer.effect(
  ResourceCleanupService,
  Effect.gen(function* () {
    const terminals = yield* TerminalManager.TerminalManager;
    const previews = yield* PreviewManager.PreviewManager;
    const devices = yield* DeviceService.DeviceService;
    const fileSystem = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const projects = yield* ProjectService.ProjectService;
    const sql = yield* SqlClient.SqlClient;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

    // An imported or other live thread may still point at the same native session.
    const nativeSessionInUse = (
      threadId: ThreadId,
      session: NativeSessionDeletion["sessions"][number],
    ) =>
      sql<{ readonly used: number }>`
        SELECT 1 AS used
        FROM orchestration_v2_projection_provider_threads AS provider
        JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
        WHERE provider.provider_instance_id = ${session.providerInstanceId}
          AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') = ${session.nativeThreadId}
          AND thread.thread_id != ${threadId}
          AND thread.deleted_at IS NULL
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));

    const deleteNativeSession = Effect.fn("ResourceCleanupService.deleteNativeSession")(
      function* (input: NativeSessionDeletion, session: NativeSessionDeletion["sessions"][number]) {
        const instance = yield* providerInstances.getInstance(session.providerInstanceId);
        const deleteSession = instance?.deleteNativeSession;
        if (instance === undefined || deleteSession === undefined) return;
        const snapshot = yield* instance.snapshot.getSnapshot;
        // Capabilities stay unknown until the first probe (e.g. a delete replayed at startup); the
        // management runtime then checks the agent's advertised session/delete itself.
        if (!snapshot.enabled || snapshot.nativeSessions?.canDelete === false) return;
        // Same permit as Native sessions import and delete, so an import cannot claim the session
        // between the ownership check and session/delete.
        yield* coordinator.withSessionMutation(
          Effect.gen(function* () {
            if (yield* nativeSessionInUse(input.threadId, session)) return;
            const project = yield* projects.getById(input.projectId, { includeDeleted: true });
            if (Option.isNone(project)) return;
            yield* deleteSession({
              cwd: project.value.workspaceRoot,
              sessionId: session.nativeThreadId,
            });
          }),
        );
      },
      (effect, input, session) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not delete the deleted thread's native provider session", {
              threadId: input.threadId,
              providerInstanceId: session.providerInstanceId,
              cause,
            }),
          ),
        ),
    );

    return {
      cleanupScheduledTasks: Effect.fn("ResourceCleanupService.cleanupScheduledTasks")(function (
        threadId: ThreadId,
      ) {
        return scheduledTasks
          .deleteForThread(threadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ResourceCleanupError({ operation: "scheduled-tasks", threadId, cause }),
            ),
          );
      }),
      cleanupTerminals: Effect.fn("ResourceCleanupService.cleanupTerminals")(function (
        threadId: string,
      ) {
        return terminals
          .close({ threadId, deleteHistory: true })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "terminal", threadId, cause }),
            ),
          );
      }),
      cleanupPreviews: Effect.fn("ResourceCleanupService.cleanupPreviews")(function (
        threadId: string,
      ) {
        return previews
          .close({ threadId: ThreadId.make(threadId) })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "preview", threadId, cause }),
            ),
          );
      }),
      cleanupDevices: Effect.fn("ResourceCleanupService.cleanupDevices")(function* (
        threadId: ThreadId,
      ) {
        // One close per session, so a reconnecting host does not keep the other hosts' claims.
        const sessions = yield* devices.sessionsForThread(threadId);
        const [, failures] = yield* Effect.partition(
          sessions,
          (session) =>
            devices.close({ threadId, hostId: session.hostId, deviceId: session.deviceId }),
          { concurrency: 1 },
        );
        const [failure] = failures;
        if (failure !== undefined)
          return yield* new ResourceCleanupError({ operation: "device", threadId, cause: failure });
      }),
      cleanupAttachments: Effect.fn("ResourceCleanupService.cleanupAttachments")(function (
        attachmentIds: ReadonlyArray<string>,
      ) {
        return Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const extension = parseAttachmentFileExtension(attachmentId);
            const path =
              resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId,
              }) ??
              (extension
                ? resolveAttachmentRelativePath({
                    attachmentsDir: config.attachmentsDir,
                    relativePath: `${attachmentId}.${extension}`,
                  })
                : null);
            return path === null
              ? Effect.void
              : removeAttachmentFiles(fileSystem, path).pipe(
                  Effect.mapError(
                    (cause) =>
                      new ResourceCleanupError({ operation: "attachment", attachmentId, cause }),
                  ),
                );
          },
          { discard: true, concurrency: 4 },
        );
      }),
      deleteNativeSessions: Effect.fn("ResourceCleanupService.deleteNativeSessions")(function (
        input: NativeSessionDeletion,
      ) {
        return Effect.forEach(input.sessions, (session) => deleteNativeSession(input, session), {
          discard: true,
        });
      }),
    };
  }),
);
