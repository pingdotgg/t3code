import {
  AcpRegistryOperationError,
  CommandId,
  PROVIDER_SESSION_ACCESS_DENIED_CODE,
  type ThreadId,
  type AcpRegistryImportSessionInput,
  type AcpRegistryImportSessionResult,
  type AcpRegistryListSessionsInput,
  type AcpRegistryListSessionsResult,
  type Project,
  type ProjectId,
  type ProviderThreadId,
  type OrchestrationV2ThreadShell,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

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

interface SessionOwner {
  readonly threadId: ThreadId;
  readonly bindingId: ProviderThreadId;
}

function isDisconnectedSession(
  owner: SessionOwner | null,
  thread: OrchestrationV2ThreadShell | null,
) {
  return (
    owner !== null &&
    thread?.activeProviderThreadId === owner.bindingId &&
    thread.lastErrorCode === PROVIDER_SESSION_ACCESS_DENIED_CODE
  );
}

function isHistoryPending(owner: SessionOwner | null, thread: OrchestrationV2ThreadShell) {
  return (
    (!owner ||
      !thread.activeProviderThreadId ||
      owner.bindingId === thread.activeProviderThreadId) &&
    AgentSessionImporter.isNativeHistoryPending({
      historyOrigin: thread.historyOrigin,
      hasRun: thread.latestRunId !== null,
    })
  );
}

export class AcpRegistrySessions extends Context.Service<
  AcpRegistrySessions,
  {
    readonly project: (projectId: ProjectId) => Effect.Effect<Project, AcpRegistryOperationError>;
    readonly listSessions: (
      input: AcpRegistryListSessionsInput,
    ) => Effect.Effect<AcpRegistryListSessionsResult, AcpRegistryOperationError>;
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
    }) => Effect.Effect<SessionOwner | null, AcpRegistryOperationError>;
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
  const auth = yield* ProviderAuthService.ProviderAuthService;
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
    const rows = yield* sql<SessionOwner>`
      SELECT provider.thread_id AS threadId, provider.provider_thread_id AS bindingId
      FROM orchestration_v2_projection_provider_threads AS provider
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
      WHERE provider.driver = ${input.driver}
        AND provider.provider_instance_id = ${input.instanceId}
        AND json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') = ${input.sessionId}
        AND thread.deleted_at IS NULL
      ORDER BY (provider.provider_thread_id = thread.active_provider_thread_id) DESC, thread.updated_at DESC
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect ACP session ownership.",
            cause,
          }),
      ),
    );
    return rows[0] ?? null;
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

  const listSessions = Effect.fn("AcpRegistrySessions.listSessions")(function* (
    input: AcpRegistryListSessionsInput,
  ) {
    const { workspaceRoot } = yield* project(input.projectId);
    const { instance, manager } = yield* sessionManager(input.instanceId);
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (snapshot.nativeSessions?.canList !== true)
      return yield* new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "The ACP agent does not advertise session listing.",
      });
    const listed = yield* manager.listSessions({
      cwd: workspaceRoot,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    const sessions = yield* Effect.forEach(
      listed.sessions,
      (session) =>
        Effect.gen(function* () {
          const key = {
            driver: instance.driverKind,
            instanceId: input.instanceId,
            sessionId: session.sessionId,
          };
          const owner = yield* findOwner(key);
          const threadId = owner?.threadId ?? importedThreadId(key);
          const thread = yield* threadManagement.getThreadShell(threadId).pipe(
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "session_import_failed",
                  message: "Could not inspect existing imported ACP sessions.",
                  cause,
                }),
            ),
          );
          return {
            ...session,
            importedThreadId: thread?.id ?? null,
            ...(isDisconnectedSession(owner, thread) ? { disconnected: true } : {}),
            ...(thread && isHistoryPending(owner, thread) ? { nativeHistoryPending: true } : {}),
          };
        }),
      { concurrency: 16 },
    );
    return { ...listed, sessions };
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
    const threadId = owner?.threadId ?? importedThreadId(sessionKey);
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
      const repairing = isHistoryPending(owner, existing);
      const verifyRead = isDisconnectedSession(owner, existing)
        ? instance.orchestrationAdapter.verifySessionRead
        : undefined;
      if (!repairing && !verifyRead) return { threadId, imported: false } as const;
      const historyDirectory =
        existing.worktreePath ??
        (existing.projectId === input.projectId
          ? workspaceRoot
          : (yield* project(existing.projectId)).workspaceRoot);
      if (verifyRead) {
        const readable = yield* verifyRead(input.sessionId, historyDirectory).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "session_import_failed",
                message: "Could not verify access to this conversation. Try again.",
                cause,
              }),
          ),
        );
        if (!readable) {
          return yield* new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not reconnect to this conversation.",
          });
        }
        yield* auth.recordSessionRead(input.instanceId, input.sessionId).pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistryOperationError({
                reason: "session_import_failed",
                message: "Could not update the reconnected conversation.",
                threadId,
                cause,
              }),
          ),
        );
      }
      if (!repairing) return yield* resultAfterRead(threadId, false);
      yield* importHistory(threadId, historyDirectory);
      return yield* resultAfterRead(threadId, true);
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
      if (racedOwner !== null) return { threadId: racedOwner.threadId, imported: false } as const;
      return yield* new AcpRegistryOperationError({
        reason: "session_import_failed",
        message: "Could not create a T3 thread for the ACP session.",
        cause: launched.failure,
      });
    }
    const launchedThreadId = launched.success.threadId;
    // The launched thread stays history-pending, so importing this session again repairs it.
    yield* importHistory(launchedThreadId, workspaceRoot);
    return yield* resultAfterRead(launchedThreadId, true);
  }, coordinator.withSessionMutation);

  const resultAfterRead = Effect.fn("AcpRegistrySessions.resultAfterRead")(function* (
    threadId: ThreadId,
    imported: boolean,
  ) {
    const shell = yield* threadManagement.getThreadShell(threadId).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not inspect the imported ACP conversation.",
            threadId,
            cause,
          }),
      ),
    );
    return {
      threadId,
      imported,
      ...(shell?.lastErrorCode === PROVIDER_SESSION_ACCESS_DENIED_CODE
        ? { disconnected: true }
        : {}),
    };
  });

  const importHistory = Effect.fn("AcpRegistrySessions.importHistory")(function* (
    threadId: ThreadId,
    workspaceRoot: string,
  ) {
    yield* agentSessionImporter.importNativeHistory({ threadId, workspaceRoot }).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const shell = yield* threadManagement
            .getThreadShell(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          return yield* new AcpRegistryOperationError({
            reason: "session_import_failed",
            message: "Could not import the ACP session history.",
            threadId,
            ...(shell
              ? { disconnected: shell.lastErrorCode === PROVIDER_SESSION_ACCESS_DENIED_CODE }
              : {}),
            cause,
          });
        }),
      ),
    );
  });

  return AcpRegistrySessions.of({
    project,
    sessionManager,
    findOwner,
    importSession,
    listSessions,
  });
});

export const layer = Layer.effect(AcpRegistrySessions, make);
