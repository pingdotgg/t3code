import { ThreadId, type ProjectId, type ProviderInstanceId } from "@t3tools/contracts";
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
  /** Best effort: a provider that cannot delete its native session keeps it. */
  readonly releaseNativeSessions: (input: NativeSessionReleaseInput) => Effect.Effect<void>;
}>("t3/orchestration-v2/ResourceCleanupService", {
  defaultValue: () => ({
    cleanupScheduledTasks: () => Effect.void,
    cleanupTerminals: () => Effect.void,
    cleanupPreviews: () => Effect.void,
    cleanupDevices: () => Effect.void,
    cleanupAttachments: () => Effect.void,
    releaseNativeSessions: () => Effect.void,
  }),
}) {}

export interface NativeSessionReleaseInput {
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

    // Another live thread (an import of the same native session) still needs it.
    const nativeSessionStillUsed = (
      input: NativeSessionReleaseInput,
      session: NativeSessionReleaseInput["sessions"][number],
    ) =>
      sql<{ readonly used: number }>`
        SELECT 1 AS used
        FROM orchestration_v2_projection_provider_threads AS provider_thread
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = provider_thread.thread_id
        WHERE provider_thread.provider_instance_id = ${session.providerInstanceId}
          AND json_extract(provider_thread.payload_json, '$.nativeThreadRef.nativeId') = ${session.nativeThreadId}
          AND thread.thread_id != ${input.threadId}
          AND thread.deleted_at IS NULL
        LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));

    const releaseNativeSession = Effect.fn("ResourceCleanupService.releaseNativeSession")(
      function* (
        input: NativeSessionReleaseInput,
        session: NativeSessionReleaseInput["sessions"][number],
      ) {
        const instance = yield* providerInstances.getInstance(session.providerInstanceId);
        if (instance === undefined || !instance.enabled) {
          return yield* Effect.logWarning(
            "Could not release the native provider session: its provider instance is unavailable",
            { threadId: input.threadId, providerInstanceId: session.providerInstanceId },
          );
        }
        const manager = instance.acpSessionManagement;
        if (manager === undefined) return;
        const capabilities = (yield* instance.snapshot.getSnapshot).nativeSessions;
        if (capabilities?.canDelete !== true || (yield* nativeSessionStillUsed(input, session))) {
          return;
        }
        const project = yield* projects.getById(input.projectId, { includeDeleted: true });
        if (Option.isNone(project)) return;
        yield* manager.deleteSession({
          cwd: project.value.workspaceRoot,
          sessionId: session.nativeThreadId,
        });
      },
      (effect, input, session) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not release the native provider session", {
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
      releaseNativeSessions: Effect.fn("ResourceCleanupService.releaseNativeSessions")(function (
        input: NativeSessionReleaseInput,
      ) {
        return Effect.forEach(input.sessions, (session) => releaseNativeSession(input, session), {
          discard: true,
        });
      }),
    };
  }),
);
