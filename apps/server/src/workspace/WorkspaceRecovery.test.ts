import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, ProviderSessionId, ProviderDriverKind } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import { emptyProjection } from "../orchestration-v2/ProjectionStore.ts";
import { planWorkspaceBinding } from "../orchestration-v2/WorkspaceBinding.ts";
import { workspaceFixture, workspaceThreadFixture } from "../../testkit/workspaceFixtures.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import * as WorkspaceRecovery from "./WorkspaceRecovery.ts";
import { Preparation } from "./WorkspaceProvisioner.ts";
import { RestoreJournal } from "./WorkspaceRestore.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";

const encodePreparation = Schema.encodeEffect(Schema.fromJsonString(Preparation));
const encodeJournal = Schema.encodeEffect(Schema.fromJsonString(RestoreJournal));
const decodeJournal = Schema.decodeEffect(Schema.fromJsonString(RestoreJournal));

const makeDependencies = (
  projection: Ref.Ref<ReturnType<typeof emptyProjection>>,
  dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
) =>
  Layer.mergeAll(
    Layer.mock(WorkspaceRepositoryResolver.WorkspaceRepositoryResolver)({
      verify: () => Effect.void,
    }),
    Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({ detach: () => Effect.void }),
    Layer.mock(TerminalManager.TerminalManager)({
      subscribeMetadata: (listener) =>
        listener({ type: "snapshot", terminals: [] }).pipe(Effect.as(() => {})),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: () => Ref.get(projection),
      dispatch,
    }),
  );

it.effect(
  "keeps recovery frozen until a new revision commits and resumes an interrupted binding with the same revision",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const workspace = workspaceFixture();
      const thread = workspaceThreadFixture(workspace);
      const projection = yield* Ref.make(
        emptyProjection({
          type: "thread.created",
          id: EventId.make("created"),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        }),
      );
      const initial = yield* Ref.get(projection);
      yield* Ref.set(projection, {
        ...initial,
        providerSessions: [
          {
            id: ProviderSessionId.make("shared-codex-session"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: thread.providerInstanceId,
            status: "ready",
            cwd: workspace.resources[0]!.checkoutRoot,
            model: "test",
            capabilities: CodexProviderCapabilities,
            createdAt: thread.createdAt,
            updatedAt: thread.updatedAt,
            lastError: null,
          },
        ],
      });
      const rejectFirstBinding = yield* Ref.make(true);
      const payload = yield* encodeJournal({ workspace, backups: [] });
      yield* sql`INSERT INTO workspace_restores (thread_id, stage, payload_json) VALUES (${thread.id}, 'recovery-required', ${payload})`;
      const dependencies = makeDependencies(projection, (command) =>
        Effect.gen(function* () {
          if (command.type === "provider-session.detach") {
            yield* Ref.update(projection, (current) => ({
              ...current,
              providerSessions: current.providerSessions.filter(
                (session) => session.id !== command.providerSessionId,
              ),
            }));
            return { sequence: 1, storedEvents: [] };
          }
          if (command.type !== "thread.workspace.bind")
            return yield* Effect.die("unexpected command");
          if (yield* Ref.getAndSet(rejectFirstBinding, false))
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "interrupted before commit",
            });
          const current = yield* Ref.get(projection);
          const planned = planWorkspaceBinding({
            command,
            projection: current,
            now: current.thread.updatedAt,
          });
          assert.isTrue(Result.isSuccess(planned));
          yield* Ref.set(projection, { ...current, thread: Result.getOrThrow(planned) });
          return { sequence: 1, storedEvents: [] };
        }),
      );
      yield* Effect.gen(function* () {
        const recovery = yield* WorkspaceRecovery.WorkspaceRecovery;
        const target = { threadId: thread.id, expectedRevisionId: workspace.id };
        assert.equal((yield* recovery.resolve({ ...target, action: "inspect" })).kind, "restore");
        yield* recovery.resolve({ ...target, action: "accept-current-files" }).pipe(Effect.flip);
        const [beforeRetry] = yield* sql<{
          stage: string;
          payload_json: string;
        }>`SELECT stage, payload_json FROM workspace_restores`;
        assert.equal(beforeRetry!.stage, "recovering-binding");
        const recorded = yield* decodeJournal(beforeRetry!.payload_json);
        assert.equal((yield* Ref.get(projection)).thread.workspace?.id, workspace.id);
        assert.equal(
          (yield* recovery.resolve({ ...target, action: "accept-current-files" })).kind,
          "ready",
        );
        const rebound = (yield* Ref.get(projection)).thread;
        assert.equal(rebound.workspace?.id, recorded.recoveryWorkspace?.id);
        assert.equal(rebound.workspace?.previousRevisionId, workspace.id);
        assert.deepEqual(rebound.workspace?.resources, workspace.resources);
        assert.isNull(rebound.activeProviderThreadId);
        assert.include(
          (yield* recovery.resolve({ ...target, action: "inspect" }).pipe(Effect.flip)).message,
          "changed",
        );
      }).pipe(Effect.provide(WorkspaceRecovery.layer.pipe(Layer.provide(dependencies))));
    }).pipe(
      Effect.provide(
        Sqlite.layerMemory.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

it.effect(
  "returns ready without waiting when inspect runs during active preparation, and shares concurrent inspects once released",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const workspace = workspaceFixture();
      const baseThread = workspaceThreadFixture(workspace);
      const thread = { ...baseThread, workspace: undefined };
      const projection = yield* Ref.make(
        emptyProjection({
          type: "thread.created",
          id: EventId.make("created"),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        }),
      );
      const preparationPayload = yield* encodePreparation({
        id: workspace.id,
        threadId: thread.id,
        projectId: thread.projectId,
        config: {
          version: 1,
          primaryRootId: workspace.primaryRootId,
          roots: workspace.bindings.map((binding) => ({
            id: binding.rootId,
            alias: binding.alias,
            description: binding.description,
            sourcePath: binding.sourcePathAtBind,
            accessIntent: binding.accessIntent,
            defaultSelected: true,
          })),
        },
        mode: "isolated",
        bindings: workspace.bindings,
        resources: workspace.resources.map((source) => ({
          source,
          path: source.checkoutRoot,
          branch: "feature",
          baseCommit: "abc123",
          baseRef: "main",
          submodules: null,
          submodulesReady: true,
          setup: "running",
          ready: false,
        })),
        createdAt: workspace.createdAt,
      });
      yield* sql`INSERT INTO workspace_preparations (thread_id, payload_json) VALUES (${thread.id}, ${preparationPayload})`;
      const dependencies = makeDependencies(projection, () => Effect.die("unexpected dispatch"));
      yield* Effect.gen(function* () {
        const recovery = yield* WorkspaceRecovery.WorkspaceRecovery;
        const leaseEntered = yield* Deferred.make<void>();
        const releaseLease = yield* Deferred.make<void>();
        const preparing = yield* withWorkspaceLease(
          `prepare:${thread.id}`,
          Deferred.succeed(leaseEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLease)),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(leaseEntered);

        const duringPrepare = yield* recovery.resolve({
          threadId: thread.id,
          expectedRevisionId: null,
          action: "inspect",
        });
        assert.equal(duringPrepare.kind, "ready");
        // Bound workspaces wait for exclusive leases instead of returning a false ready result.
        const restorePayload = yield* encodeJournal({ workspace, backups: [] });
        yield* sql`INSERT INTO workspace_restores (thread_id, stage, payload_json) VALUES (${thread.id}, 'recovery-required', ${restorePayload})`;
        yield* Ref.update(projection, (current) => ({
          ...current,
          thread: { ...current.thread, workspace },
        }));
        assert.include(
          (yield* recovery
            .resolve({
              threadId: thread.id,
              expectedRevisionId: null,
              action: "inspect",
            })
            .pipe(Effect.flip)).message,
          "changed",
        );
        const boundInspect = yield* recovery
          .resolve({
            threadId: thread.id,
            expectedRevisionId: workspace.id,
            action: "inspect",
          })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.isUndefined(boundInspect.pollUnsafe());

        yield* Deferred.succeed(releaseLease, undefined);
        yield* Fiber.join(preparing);
        assert.equal((yield* Fiber.join(boundInspect)).kind, "restore");

        yield* sql`DELETE FROM workspace_restores WHERE thread_id = ${thread.id}`;
        yield* Ref.update(projection, (current) => ({
          ...current,
          thread: { ...current.thread, workspace: undefined },
        }));

        const [first, second] = yield* Effect.all(
          [
            recovery.resolve({
              threadId: thread.id,
              expectedRevisionId: null,
              action: "inspect",
            }),
            recovery.resolve({
              threadId: thread.id,
              expectedRevisionId: null,
              action: "inspect",
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(first.kind, "preparation");
        assert.equal(second.kind, "preparation");
      }).pipe(Effect.provide(WorkspaceRecovery.layer.pipe(Layer.provide(dependencies))));
    }).pipe(
      Effect.provide(
        Sqlite.layerMemory.pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
