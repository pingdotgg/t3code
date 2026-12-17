import * as ProjectionStore from "./ProjectionStore.ts";
import * as WorkspaceRestore from "../workspace/WorkspaceRestore.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import {
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
  type WorkspaceCheckoutIdentity,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { makeHasGitDirectory } from "../worktreesDirectory.ts";
import { worktreeDependencyEnvironment } from "../workspace/worktreeDependencyEnvironment.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<
  RuntimePolicyResolveError,
  { readonly brand: unique symbol }
>()("RuntimePolicyResolveError", {
  projectId: ProjectId,
  providerInstanceId: ProviderInstanceId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (typeof this.cause === "string") return this.cause;
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<
  RuntimePolicyAboveCeilingError,
  { readonly brand: unique symbol }
>()("RuntimePolicyAboveCeilingError", {
  threadId: ThreadId,
  runtimeMode: RuntimeMode,
  maxRuntimeMode: RuntimeMode,
  organization: Schema.String,
}) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
    /** Deferred dispatch validates policy before its isolated checkout is provisioned. */
    readonly preparingWorkspace?: boolean;
    readonly includeWorkspace?: boolean;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "t3/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

const requireIsolatedWorkspace = (thread: OrchestrationV2AppThread) =>
  thread.lineage.isolatedWorkspace === true &&
  (thread.workspace === undefined
    ? thread.worktreePath === null
    : thread.workspace.mode !== "isolated")
    ? Effect.fail(
        new RuntimePolicyResolveError({
          projectId: thread.projectId,
          providerInstanceId: thread.modelSelection.instanceId,
          cause:
            "The isolated worktree is not ready. Wait for setup, or return to the source conversation and create a new isolated task.",
        }),
      )
    : Effect.void;
export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const refuseAboveCeiling = (
  managedPolicy: ServerSettings.ServerSettingsService["Service"]["managedPolicy"],
  thread: OrchestrationV2AppThread,
) => {
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
  return managedPolicy !== undefined &&
    maxRuntimeMode !== undefined &&
    isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? Effect.fail(
        new RuntimePolicyAboveCeilingError({
          threadId: thread.id,
          runtimeMode: thread.runtimeMode,
          maxRuntimeMode,
          organization: managedPolicy.organization,
        }),
      )
    : Effect.void;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        return yield* base.resolve(input);
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const workspaceRestore = yield* Effect.serviceOption(WorkspaceRestore.WorkspaceRestore);
    const repositoryResolver = yield* Effect.serviceOption(
      WorkspaceRepositoryResolver.WorkspaceRepositoryResolver,
    );
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const { managedPolicy } = serverSettings;
    const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;
    // Real servers and SQLite-backed tests narrow the busy-thread scan in the database; a store
    // mock without SQL falls back to its full shell snapshot.
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOption = yield* Effect.serviceOption(Path.Path);
    // Resolved once per policy instance; each repository probe would otherwise rebuild it.
    const hasGitDirectory =
      Option.isSome(fsOption) && Option.isSome(pathOption)
        ? yield* makeHasGitDirectory.pipe(
            Effect.provideService(FileSystem.FileSystem, fsOption.value),
            Effect.provideService(Path.Path, pathOption.value),
          )
        : undefined;

    const busyThreadIdsSql = (sql: SqlClient.SqlClient) => sql`
      SELECT thread_id
      FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
      WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND status <> 'queued'
      UNION
      SELECT thread_id
      FROM orchestration_v2_projection_provider_threads
      WHERE thread_id IS NOT NULL
        AND CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
          ELSE 0 END
      UNION
      SELECT i.thread_id
      FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id
      WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND (i.run_id IS NULL OR r.status <> 'rolled_back')
      UNION
      -- Pinned: without SQLite stats the planner scans every turn item instead of owed subagents.
      SELECT task.thread_id
      FROM orchestration_v2_projection_subagents task
        INDEXED BY orchestration_v2_projection_subagents_owed_delivery_idx
      CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = task.run_id
      CROSS JOIN orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        ON i.node_id = task.subagent_id
        AND i.thread_id = task.thread_id
        AND i.type = 'subagent'
      WHERE task.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND r.status <> 'rolled_back'
        AND task.completion_delivery_state IN ('claimed', 'pending')
        AND task.origin = 'app_owned'
        AND i.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND CASE WHEN json_valid(r.payload_json)
          THEN json_extract(r.payload_json, '$.delegatedCompletion.disposition') END = 'open'
        AND CASE WHEN json_valid(r.payload_json)
          THEN json_extract(r.payload_json, '$.delegatedCompletion.delivery.messageId') END IS NOT NULL
      UNION
      SELECT pt.thread_id
      FROM orchestration_v2_projection_threads pt
        INDEXED BY orchestration_v2_projection_threads_pull_requests_idx
      WHERE pt.deleted_at IS NULL
        AND (CASE WHEN json_valid(pt.payload_json) THEN json_type(pt.payload_json, '$.pullRequests[0]') END) IS NOT NULL
        AND json_type(pt.payload_json, '$.pullRequests') = 'array'
        AND EXISTS (
          SELECT 1 FROM json_each(pt.payload_json, '$.pullRequests') pr
          WHERE json_extract(pr.value, '$.watch') IS NOT NULL
            AND COALESCE(json_extract(pr.value, '$.source'), '') != 'stack-dismissed'
        )
    `;

    const selectCandidateThreadIds = (
      sql: SqlClient.SqlClient,
      excludedThreadId: ThreadId,
      options: { readonly requireWorkspace: boolean; readonly includePendingRestores: boolean },
    ) =>
      sql<{ readonly thread_id: string }>`
        WITH candidate_thread_ids(thread_id) AS MATERIALIZED (
          ${busyThreadIdsSql(sql)}
          ${
            options.includePendingRestores
              ? sql`
                  UNION
                  SELECT thread_id FROM workspace_restores WHERE stage != 'complete'
                  UNION
                  SELECT wt.thread_id
                  FROM workspace_restores j
                  CROSS JOIN json_each(
                    CASE WHEN json_valid(j.payload_json) THEN j.payload_json END,
                    '$.workspace.resources'
                  ) jr
                  CROSS JOIN orchestration_v2_projection_threads wt
                  CROSS JOIN json_each(
                    CASE WHEN json_valid(wt.payload_json) THEN wt.payload_json END,
                    '$.workspace.resources'
                  ) tr
                  WHERE j.stage != 'complete'
                    AND wt.deleted_at IS NULL
                    AND CASE WHEN json_valid(wt.payload_json)
                      THEN json_extract(wt.payload_json, '$.workspace') END IS NOT NULL
                    AND json_extract(tr.value, '$.id') = json_extract(jr.value, '$.id')
                `
              : sql``
          }
        )
        SELECT t.thread_id
        FROM candidate_thread_ids b
        CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = b.thread_id
        WHERE t.deleted_at IS NULL
          AND t.thread_id != ${excludedThreadId}
          ${
            options.requireWorkspace
              ? sql`
                  AND CASE WHEN json_valid(t.payload_json)
                    THEN json_extract(t.payload_json, '$.workspace') END IS NOT NULL
                `
              : sql``
          }
          AND COALESCE(
            CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.sideChat') END,
            0
          ) != 1
          AND COALESCE(
            CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.readOnlyWorkspace') END,
            0
          ) != 1
      `;

    const selectBusyCandidateThreadIds = (sql: SqlClient.SqlClient, excludedThreadId: ThreadId) =>
      selectCandidateThreadIds(sql, excludedThreadId, {
        requireWorkspace: false,
        includePendingRestores: false,
      });

    const selectWorkspaceCandidateThreadIds = (
      sql: SqlClient.SqlClient,
      excludedThreadId: ThreadId,
      includePendingRestores: boolean,
    ) =>
      selectCandidateThreadIds(sql, excludedThreadId, {
        requireWorkspace: true,
        includePendingRestores,
      });

    // A directory that exists but has no Git directory cannot be another task's checkout, so it
    // is skipped without SQL queries, snapshot hydration, or a git subprocess.
    const isKnownNonGitDirectory = Effect.fnUntraced(function* (cwd: string) {
      if (!Option.isSome(fsOption) || hasGitDirectory === undefined) return false;
      const exists = yield* fsOption.value.exists(cwd).pipe(Effect.orElseSucceed(() => false));
      return exists && !(yield* hasGitDirectory(cwd).pipe(Effect.orElseSucceed(() => true)));
    });

    const inspectRepositoryIfPresent = Effect.fnUntraced(function* (cwd: string) {
      if (!Option.isSome(repositoryResolver)) return Option.none<WorkspaceCheckoutIdentity>();
      if (yield* isKnownNonGitDirectory(cwd)) {
        return Option.none<WorkspaceCheckoutIdentity>();
      }
      const resolver = repositoryResolver.value;
      // Layer.mock fills omitted members with a callable defect, so check the own keys.
      return Object.hasOwn(resolver, "inspectIfRepository")
        ? yield* resolver.inspectIfRepository(cwd).pipe(
            Effect.map(Option.fromNullOr),
            Effect.orElseSucceed(() => Option.none()),
          )
        : yield* resolver.inspect(cwd).pipe(Effect.option);
    });

    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        yield* refuseAboveCeiling(managedPolicy, input.thread);
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        if (!input.preparingWorkspace) yield* requireIsolatedWorkspace(input.thread);
        const sideChat = input.thread.lineage.sideChat === true;
        const readOnly = sideChat || input.thread.lineage.readOnlyWorkspace === true;
        const capabilities =
          !readOnly || instance === undefined
            ? undefined
            : yield* instance.orchestrationAdapter.getCapabilities().pipe(
                Effect.mapError(
                  (cause) =>
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause,
                    }),
                ),
              );
        if (readOnly && capabilities?.runtimePolicy.supportsReadOnly !== true) {
          return yield* new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: sideChat
              ? "This provider cannot enforce read-only side chats. Choose Codex or Claude, or start an isolated task."
              : "This provider cannot enforce read-only execution in a shared workspace. Choose Codex or Claude, or start an isolated task.",
          });
        }
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        // One probe per directory for the whole pass: busy Bot or scratch threads share a cwd.
        const inspectedRepositories = new Map<string, Option.Option<WorkspaceCheckoutIdentity>>();
        const inspectRepositoryOnce = (cwd: string) => {
          const cached = inspectedRepositories.get(cwd);
          if (cached !== undefined) return Effect.succeed(cached);
          return inspectRepositoryIfPresent(cwd).pipe(
            Effect.tap((checkout) =>
              Effect.sync(() => {
                inspectedRepositories.set(cwd, checkout);
              }),
            ),
          );
        };
        if (input.thread.workspace !== undefined) {
          const workspace = input.thread.workspace;
          if (!readOnly && !input.preparingWorkspace && Option.isSome(projections)) {
            const candidateThreadIds = Option.isSome(sqlOption)
              ? yield* selectBusyCandidateThreadIds(sqlOption.value, input.thread.id).pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
                  Effect.mapError(
                    (cause) =>
                      new RuntimePolicyResolveError({
                        projectId: input.thread.projectId,
                        providerInstanceId: input.modelSelection.instanceId,
                        cause,
                      }),
                  ),
                )
              : undefined;
            // With SQL available, only busy candidate threads hydrate; none means no snapshot.
            if (candidateThreadIds === undefined || candidateThreadIds.length > 0) {
              const shell = yield* projections.value
                .getShellSnapshot(
                  candidateThreadIds === undefined ? undefined : { threadIds: candidateThreadIds },
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new RuntimePolicyResolveError({
                        projectId: input.thread.projectId,
                        providerInstanceId: input.modelSelection.instanceId,
                        cause,
                      }),
                  ),
                );
              const resourceIds = new Set(workspace.resources.map((resource) => resource.id));
              const checkoutRoots = new Set(
                workspace.resources.map((resource) => resource.checkoutRoot),
              );
              for (const thread of [...shell.threads, ...shell.archivedThreads]) {
                // In-place forks inherit the parent's workspace revision and share its worktree.
                const sharesInheritedWorkspace =
                  thread.lineage.rootThreadId === input.thread.lineage.rootThreadId &&
                  thread.workspace?.id === workspace.id;
                if (
                  thread.id === input.thread.id ||
                  sharesInheritedWorkspace ||
                  thread.lineage.sideChat === true ||
                  thread.lineage.readOnlyWorkspace === true ||
                  thread.deletedAt !== null ||
                  (!["preparing", "starting", "running", "waiting"].includes(thread.status) &&
                    (thread.pendingBackgroundTasks?.length ?? 0) === 0)
                )
                  continue;
                let shared =
                  thread.workspace?.resources.some(
                    (resource) =>
                      resourceIds.has(resource.id) || checkoutRoots.has(resource.checkoutRoot),
                  ) ?? false;
                // A thread that already matched by resource id, or owns a workspace, needs no lookup.
                if (!shared && !thread.workspace && Option.isSome(repositoryResolver)) {
                  const cwd =
                    thread.worktreePath ??
                    thread.projectWorkspaceRoot ??
                    Option.getOrUndefined(
                      yield* projects.get(thread.projectId).pipe(
                        Effect.mapError(
                          (cause) =>
                            new RuntimePolicyResolveError({
                              projectId: input.thread.projectId,
                              providerInstanceId: input.modelSelection.instanceId,
                              cause,
                            }),
                        ),
                      ),
                    )?.workspaceRoot;
                  if (cwd !== undefined) {
                    const checkout = yield* inspectRepositoryOnce(cwd);
                    shared =
                      Option.isSome(checkout) &&
                      workspace.resources.some(
                        (resource) => resource.identity.gitDir === checkout.value.gitDir,
                      );
                  }
                }
                if (shared)
                  return yield* new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause:
                      "A repository is currently used by another task. Create an isolated worktree group or wait for that task to stop.",
                  });
              }
            }
          }
          if (Option.isSome(workspaceRestore))
            yield* workspaceRestore.value.assertReady(input.thread.id, workspace).pipe(
              Effect.mapError(
                (cause) =>
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
          if (Option.isSome(repositoryResolver))
            yield* Effect.forEach(
              workspace.resources,
              (resource) => repositoryResolver.value.verify(resource.identity),
              { discard: true },
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new RuntimePolicyResolveError({
                    projectId: input.thread.projectId,
                    providerInstanceId: input.modelSelection.instanceId,
                    cause,
                  }),
              ),
            );
          const capabilities =
            workspace.bindings.length > 1 ||
            workspace.bindings.some((binding) => binding.accessIntent === "read_only")
              ? yield* instance === undefined
                  ? Effect.void
                  : instance.orchestrationAdapter.getCapabilities().pipe(
                      Effect.mapError(
                        (cause) =>
                          new RuntimePolicyResolveError({
                            projectId: input.thread.projectId,
                            providerInstanceId: input.modelSelection.instanceId,
                            cause,
                          }),
                      ),
                    )
              : undefined;
          if (workspace.bindings.length > 1 && capabilities?.workspace?.multipleRoots !== true) {
            return yield* new RuntimePolicyResolveError({
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              cause: "This provider does not support multi-repository workspaces.",
            });
          }
          if (
            workspace.bindings.some((binding) => binding.accessIntent === "read_only") ||
            !workspace.bindings.some((binding) => binding.rootId === workspace.primaryRootId)
          ) {
            return yield* new RuntimePolicyResolveError({
              projectId: input.thread.projectId,
              providerInstanceId: input.modelSelection.instanceId,
              cause: "The provider cannot enforce this workspace configuration.",
            });
          }
        }
        const cwd =
          input.thread.workspace?.bindings.find(
            (binding) => binding.rootId === input.thread.workspace?.primaryRootId,
          )?.executionPath ??
          input.thread.worktreePath ??
          input.thread.projectWorkspaceRoot ??
          (yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause: "Project not found.",
                    }),
                  ),
                onSome: (project) => Effect.succeed(project.workspaceRoot),
              }),
            ),
          ));
        if (
          input.thread.workspace === undefined &&
          !readOnly &&
          !input.preparingWorkspace &&
          Option.isSome(projections) &&
          Option.isSome(repositoryResolver)
        ) {
          const check = Effect.gen(function* () {
            if (yield* isKnownNonGitDirectory(cwd)) return;
            const candidateThreadIds = Option.isSome(sqlOption)
              ? yield* selectWorkspaceCandidateThreadIds(
                  sqlOption.value,
                  input.thread.id,
                  Option.isSome(workspaceRestore),
                ).pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
                )
              : undefined;
            // With SQL available, no workspace thread means neither a snapshot load nor a probe.
            if (candidateThreadIds !== undefined && candidateThreadIds.length === 0) return;
            const shell = yield* projections.value.getShellSnapshot(
              candidateThreadIds === undefined ? undefined : { threadIds: candidateThreadIds },
            );
            const configured = [...shell.threads, ...shell.archivedThreads].filter(
              (thread) =>
                thread.id !== input.thread.id &&
                thread.lineage.sideChat !== true &&
                thread.lineage.readOnlyWorkspace !== true &&
                thread.deletedAt === null &&
                thread.workspace !== undefined,
            );
            if (configured.length === 0) return;
            const identity = yield* inspectRepositoryOnce(cwd);
            if (Option.isNone(identity)) return;
            for (const thread of configured) {
              if (
                !thread.workspace!.resources.some(
                  (resource) => resource.identity.gitDir === identity.value.gitDir,
                )
              )
                continue;
              if (
                ["preparing", "starting", "running", "waiting"].includes(thread.status) ||
                (thread.pendingBackgroundTasks?.length ?? 0) > 0
              )
                return yield* Effect.fail(
                  "This repository is in use by another workspace. Wait for that task or use an isolated worktree.",
                );
              if (Option.isSome(workspaceRestore))
                yield* workspaceRestore.value.assertReady(thread.id, thread.workspace);
            }
          });
          yield* check.pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
          );
        }
        // The turn can still run in its own cwd, as a single-folder thread does.
        const trackedWorkspace =
          input.includeWorkspace !== false && input.thread.workspace === undefined
            ? yield* workspaceFolders
                .forThread({
                  projectId: input.thread.projectId,
                  worktreePath: input.thread.worktreePath,
                })
                .pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning(
                      "Could not resolve the thread's tracked folders.",
                      cause,
                    ).pipe(Effect.as(undefined)),
                  ),
                )
            : undefined;
        return ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          ...(readOnly ? { approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } } : {}),
          cwd,
          ...(input.thread.workspace === undefined ? {} : { workspace: input.thread.workspace }),
          ...(input.thread.workspace?.mode === "isolated" ||
          (input.thread.workspace === undefined && input.thread.worktreePath !== null)
            ? {
                environment: worktreeDependencyEnvironment(
                  yield* serverSettings.getSettings.pipe(
                    Effect.mapError(
                      (cause) =>
                        new RuntimePolicyResolveError({
                          projectId: input.thread.projectId,
                          providerInstanceId: input.modelSelection.instanceId,
                          cause,
                        }),
                    ),
                  ),
                  input.thread.projectId,
                ),
              }
            : {}),
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
          ...(trackedWorkspace === undefined || trackedWorkspace.folders.length === 0
            ? {}
            : { workspaceFolders: trackedWorkspace }),
        });
      }),
    });
  }),
);

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
