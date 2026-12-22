import {
  AcpRegistryOperationError,
  CommandId,
  ThreadId,
  type AcpRegistryDeleteSessionInput,
  type AcpRegistryDeleteSessionResult,
  type AcpRegistryImportSessionInput,
  type AcpRegistryImportSessionResult,
  type AcpRegistryListSessionsInput,
  type AcpRegistryListSessionsResult,
  type Project,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const encodeSessionIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const inspectImportError = (cause: unknown) =>
  new AcpRegistryOperationError({
    reason: "session_import_failed",
    message: "Could not inspect existing imported ACP sessions.",
    cause,
  });

export const importedThreadId = (input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly sessionId: string;
}) =>
  IdAllocator.deriveThreadFromProviderThread({
    driver: input.driver,
    providerInstanceId: input.instanceId,
    nativeThreadId: input.sessionId,
  });

export class AcpRegistrySessions extends Context.Service<
  AcpRegistrySessions,
  {
    readonly project: (projectId: ProjectId) => Effect.Effect<Project, AcpRegistryOperationError>;
    readonly sessionManager: (instanceId: ProviderInstanceId) => Effect.Effect<
      {
        readonly instance: ProviderInstance;
        readonly manager: NonNullable<ProviderInstance["acpSessionManagement"]>;
      },
      AcpRegistryOperationError
    >;
    readonly findOwner: (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly sessionId: string;
    }) => Effect.Effect<ThreadId | null, AcpRegistryOperationError>;
    readonly listSessions: (
      input: AcpRegistryListSessionsInput,
    ) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
    readonly deleteSession: (
      input: AcpRegistryDeleteSessionInput,
    ) => Effect.Effect<AcpRegistryDeleteSessionResult, AcpRegistryOperationError>;
    /**
     * Binds a native ACP session to a T3 thread and copies its history in. Importing a
     * session whose thread still lacks its history repairs that thread instead.
     */
    readonly importSession: (
      input: AcpRegistryImportSessionInput,
    ) => Effect.Effect<AcpRegistryImportSessionResult, AcpRegistryOperationError>;
  }
>()("t3/provider/AcpRegistrySessions") {}

const make = Effect.gen(function* () {
  const projectService = yield* ProjectService.ProjectService;
  const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const agentSessionImporter = yield* AgentSessionImporter.AgentSessionImporter;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;

  const findOwner = Effect.fn("AcpRegistrySessions.findOwner")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionId: string;
  }) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT provider.thread_id
      FROM orchestration_v2_projection_provider_threads AS provider
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
      WHERE provider.driver = ${input.driver}
        AND provider.provider_instance_id = ${input.instanceId}
        -- Must match Migration 164's index expression or SQLite scans every provider thread.
        AND (
          CASE
            WHEN json_valid(provider.payload_json)
              THEN json_extract(provider.payload_json, '$.nativeThreadRef.nativeId')
          END
        ) = ${input.sessionId}
        AND thread.deleted_at IS NULL
      ORDER BY thread.updated_at DESC
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect ACP session ownership.",
            cause,
          }),
      ),
    );
    return rows[0] ? ThreadId.make(rows[0].thread_id) : null;
  });

  const findOwners = Effect.fn("AcpRegistrySessions.findOwners")(function* (input: {
    readonly driver: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly sessionIds: ReadonlyArray<string>;
  }) {
    const owners = new Map<string, ThreadId>();
    const unique = [...new Set(input.sessionIds)];
    if (unique.length === 0) return owners;
    const rows = yield* sql<{ readonly session_id: string; readonly thread_id: string }>`
      SELECT wanted.value AS session_id, provider.thread_id
      FROM json_each(${encodeSessionIds(unique)}) AS wanted
      CROSS JOIN orchestration_v2_projection_provider_threads AS provider
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
      WHERE provider.driver = ${input.driver} AND provider.provider_instance_id = ${input.instanceId}
        -- Must match Migration 164's index expression or SQLite scans every provider thread.
        AND (CASE WHEN json_valid(provider.payload_json)
          THEN json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') END) = wanted.value
        AND thread.deleted_at IS NULL
      ORDER BY thread.updated_at DESC
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(inspectImportError));
    for (const row of rows) {
      if (!owners.has(row.session_id)) owners.set(row.session_id, ThreadId.make(row.thread_id));
    }
    return owners;
  });

  const project = Effect.fn("AcpRegistrySessions.project")(function* (projectId: ProjectId) {
    const found = yield* projectService.getById(projectId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "project_not_found",
            message: `Project ${projectId} is unavailable.`,
            cause,
          }),
      ),
    );
    return yield* Effect.fromOption(
      found,
      () =>
        new AcpRegistryOperationError({
          reason: "project_not_found",
          message: `Project ${projectId} was not found.`,
        }),
    );
  });

  const sessionManager = Effect.fn("AcpRegistrySessions.sessionManager")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const instance = yield* providerInstances.getInstance(instanceId);
    if (instance === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "instance_not_found",
        message: `Provider instance ${instanceId} was not found.`,
      });
    }
    if (instance.acpSessionManagement === undefined) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: `Provider instance ${instanceId} does not expose ACP session management.`,
      });
    }
    return { instance, manager: instance.acpSessionManagement };
  });

  const importSession = Effect.fn("AcpRegistrySessions.importSession")(function* (
    input: AcpRegistryImportSessionInput,
  ) {
    const { workspaceRoot } = yield* project(input.projectId);
    const { instance } = yield* sessionManager(input.instanceId);
    const providerSnapshot = yield* instance.snapshot.getSnapshot;
    if (
      providerSnapshot.nativeSessions?.canLoad !== true &&
      providerSnapshot.nativeSessions?.canResume !== true
    ) {
      return yield* new AcpRegistryOperationError({
        reason: "session_resume_unsupported",
        message: "The ACP agent cannot load or resume native sessions.",
      });
    }
    const sessionKey = {
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    };
    const owner = yield* findOwner(sessionKey);
    const threadId = owner ?? importedThreadId(sessionKey);
    const existing = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect the imported ACP session mapping.",
            cause,
          }),
      ),
    );
    if (existing !== null) {
      // A derived ID alone does not verify the native session binding for a cross-project repair.
      if (owner === null && existing.projectId !== input.projectId)
        return { threadId, imported: false } as const;
      const repairing = AgentSessionImporter.isNativeHistoryPending({
        historyOrigin: existing.historyOrigin,
        hasRun: existing.latestRunId !== null,
      });
      if (!repairing) return { threadId, imported: false } as const;
      yield* agentSessionImporter.importNativeHistory({ threadId, workspaceRoot }).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not import the ACP session history.",
              threadId,
              cause,
            }),
        ),
      );
      return { threadId, imported: true } as const;
    }

    const provider = (yield* providerRegistry.getProviders).find(
      (candidate) => candidate.instanceId === input.instanceId,
    );
    const model =
      provider?.models.find((candidate) => candidate.isDefault)?.slug ??
      provider?.models[0]?.slug ??
      "default";
    const commandId = CommandId.make(yield* random.uuidV4());
    const launched = yield* Effect.result(
      startup.enqueueCommand(
        threadLaunch.launch({
          commandId,
          projectId: input.projectId,
          title: input.title ?? "Imported ACP session",
          modelSelection: { instanceId: input.instanceId, model },
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          importedNativeThread: {
            ref: {
              driver: instance.driverKind,
              nativeId: input.sessionId,
              strength: "strong",
            },
            metadata: {
              itemIdentityVersion: 2,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.updatedAt === undefined ? {} : { updatedAt: input.updatedAt }),
            },
          },
          createdBy: "user",
          creationSource: "web",
        }),
      ),
    );
    if (Result.isFailure(launched)) {
      const racedOwner = yield* findOwner(sessionKey).pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not inspect the imported ACP session after launch failed.",
              cause,
            }),
        ),
      );
      if (racedOwner !== null) return { threadId: racedOwner, imported: false } as const;
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "Could not create a T3 thread for the ACP session.",
        cause: launched.failure,
      });
    }
    const launchedThreadId = launched.success.threadId;
    // The launched thread stays history-pending, so importing this session again repairs it.
    yield* agentSessionImporter
      .importNativeHistory({ threadId: launchedThreadId, workspaceRoot })
      .pipe(
        Effect.mapError(
          (cause) =>
            new AcpRegistryOperationError({
              reason: "session_import_failed",
              message: "Could not import the ACP session history.",
              threadId: launchedThreadId,
              cause,
            }),
        ),
      );
    return { threadId: launchedThreadId, imported: true } as const;
  }, coordinator.withSessionMutation);

  const listSessions = Effect.fn("AcpRegistrySessions.listSessions")(function* (
    input: AcpRegistryListSessionsInput,
  ) {
    const targetProject = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    // Only a probed agent advertises listing, so a read never installs or first-starts one.
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.nativeSessions?.canList !== true) {
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "The ACP agent does not advertise session listing.",
      });
    }
    const listed = yield* manager.listSessions({
      cwd: targetProject.workspaceRoot,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    if (listed.sessions.length === 0) return { ...listed, sessions: [] };
    const owners = yield* findOwners({
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionIds: listed.sessions.map((session) => session.sessionId),
    });
    const candidates = listed.sessions.map((session) => ({
      session,
      threadId:
        owners.get(session.sessionId) ??
        importedThreadId({
          driver: instance.driverKind,
          instanceId: input.instanceId,
          sessionId: session.sessionId,
        }),
    }));
    const shellSnapshot = yield* threadManagement
      .getShellSnapshot({ threadIds: [...new Set(candidates.map(({ threadId }) => threadId))] })
      .pipe(Effect.mapError(inspectImportError));
    const shells = new Map(
      [...shellSnapshot.threads, ...shellSnapshot.archivedThreads].map((t) => [t.id, t]),
    );
    const sessions = candidates.map(({ session, threadId }) => {
      const thread = shells.get(threadId);
      return {
        ...session,
        importedThreadId: thread === undefined ? null : threadId,
        ...(thread !== undefined &&
        AgentSessionImporter.isNativeHistoryPending({
          historyOrigin: thread.historyOrigin,
          hasRun: thread.latestRunId !== null,
        })
          ? { nativeHistoryPending: true }
          : {}),
      };
    });
    return { ...listed, sessions };
  });

  const deleteSession = Effect.fn("AcpRegistrySessions.deleteSession")(function* (
    input: AcpRegistryDeleteSessionInput,
  ) {
    const targetProject = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.nativeSessions?.canDelete !== true) {
      return yield* new AcpRegistryOperationError({
        reason: "session_delete_unsupported",
        message: "The ACP agent does not advertise session deletion.",
      });
    }
    const idInput = {
      driver: instance.driverKind,
      instanceId: input.instanceId,
      sessionId: input.sessionId,
    };
    const threadId = (yield* findOwner(idInput)) ?? importedThreadId(idInput);
    const importedThread = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_delete_failed",
            message: "Could not inspect the imported ACP session mapping.",
            cause,
          }),
      ),
    );
    if (importedThread !== null) {
      return yield* new AcpRegistryOperationError({
        reason: "session_delete_failed",
        message: "Delete the imported T3 thread before deleting its native ACP session.",
      });
    }
    yield* manager.deleteSession({
      cwd: targetProject.workspaceRoot,
      sessionId: input.sessionId,
    });
    return { deleted: true } as const;
  }, coordinator.withSessionMutation);

  return AcpRegistrySessions.of({
    project,
    sessionManager,
    findOwner,
    listSessions,
    deleteSession,
    importSession,
  });
});

export const layer = Layer.effect(AcpRegistrySessions, make);
