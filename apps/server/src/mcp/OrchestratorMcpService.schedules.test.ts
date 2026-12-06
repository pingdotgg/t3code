import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type Project,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const sourceProject = ProjectId.make("project");
const destinationProject = ProjectId.make("destination");
const sourceThread = ThreadId.make("source-thread");
const destinationThread = ThreadId.make("destination-thread");
const shell = (id: ThreadId) => ({
  ...liveThreadShell(id),
  projectId: id === destinationThread ? destinationProject : sourceProject,
});

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(Projects.ProjectService)({
    getById: (id) =>
      id === sourceProject || id === destinationProject
        ? Effect.succeedSome({ id, workspaceRoot: `/projects/${id}` } as Project)
        : Effect.succeedNone,
  }),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({
    getThreadShell: (id) => Effect.succeed(shell(id)),
    getThreadRecords: (id) => Effect.succeed(idleThreadProjection(shell(id))),
  }),
  Layer.mock(Launch.ThreadLaunchService)({ isNonGitProject: () => Effect.succeed(false) }),
  Layer.mock(Git.GitVcsDriver)({
    resolvePrimaryRemoteName: () => Effect.succeed("origin"),
    resolveDefaultBranchName: (cwd) =>
      Effect.succeed(cwd === "/projects/destination" ? "develop" : "main"),
    resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
  }),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));
const mcpLayer = Mcp.layer.pipe(Layer.provideMerge(layer));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layer)),
);

const threadCaller = (threadId: ThreadId, live = true): McpInvocationScope => ({
  ...client,
  client: undefined,
  thread: {
    threadId,
    providerSessionId: "test",
    providerInstanceId: ProviderInstanceId.make(live ? "codex" : "stale-provider"),
  },
});

it.effect.each([
  { name: "an unbound task", bound: false, bindToCurrentThread: undefined },
  { name: "a bound task, dropping its old binding", bound: true, bindToCurrentThread: undefined },
  {
    name: "a bound task into the caller's destination thread",
    bound: true,
    bindToCurrentThread: true,
  },
])("moves $name to another project without resetting its state", ({ bound, bindToCurrentThread }) =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET thread_id = ${bound ? sourceThread : null},
      thread_mode = ${bound ? "continue" : "new_thread"}, run_count = 3,
      last_run_status = 'succeeded', last_run_at = '2026-10-01T00:00:00.000Z'
      WHERE task_id = ${id}`;
    const before = (yield* schedules.list()).tasks[0]!;
    const mcp = yield* Mcp.OrchestratorMcpService;
    const input = { scheduledTaskId: id, projectId: destinationProject, bindToCurrentThread };
    yield* mcp.updateScheduledTask(threadCaller(destinationThread), input);
    const after = (yield* schedules.list()).tasks[0]!;
    expect(after).toEqual({
      ...before,
      projectId: destinationProject,
      threadId: bindToCurrentThread ? destinationThread : null,
      threadMode: bindToCurrentThread ? "continue" : before.threadMode,
      workspaceStrategy: bindToCurrentThread
        ? { type: "root" }
        : { type: "worktree", baseRef: "origin/develop", startFromOrigin: true },
    });
  }).pipe(Effect.provide(mcpLayer)),
);

it.effect("an update without projectId keeps the task's project instead of the caller's", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const mcp = yield* Mcp.OrchestratorMcpService;
    yield* mcp.updateScheduledTask(threadCaller(destinationThread), {
      scheduledTaskId: id,
      title: "Edited from elsewhere",
    });
    expect((yield* schedules.list()).tasks[0]).toMatchObject({
      projectId: sourceProject,
      title: "Edited from elsewhere",
      workspaceStrategy: { type: "root" },
    });
  }).pipe(Effect.provide(mcpLayer)),
);

it.effect.each([
  {
    name: "a nonexistent destination",
    projectId: ProjectId.make("missing"),
    callerThread: destinationThread,
    live: true,
    bindToCurrentThread: undefined,
    code: "invalid_request",
  },
  {
    name: "a binding outside the destination",
    projectId: destinationProject,
    callerThread: sourceThread,
    live: true,
    bindToCurrentThread: true,
    code: "invalid_request",
  },
  {
    name: "a stale caller in the source project",
    projectId: destinationProject,
    callerThread: sourceThread,
    live: false,
    bindToCurrentThread: undefined,
    code: "parent_not_active",
  },
  {
    name: "a stale caller in the destination project",
    projectId: destinationProject,
    callerThread: destinationThread,
    live: false,
    bindToCurrentThread: undefined,
    code: "parent_not_active",
  },
])(
  "rejects $name without changing the task",
  ({ projectId, callerThread, live, bindToCurrentThread, code }) =>
    Effect.gen(function* () {
      const { schedules, id } = yield* fixture;
      const before = yield* schedules.list();
      const mcp = yield* Mcp.OrchestratorMcpService;
      const input = { scheduledTaskId: id, projectId, bindToCurrentThread };
      const error = yield* mcp
        .updateScheduledTask(threadCaller(callerThread, live), input)
        .pipe(Effect.flip);
      expect(error.code).toBe(code);
      expect(yield* schedules.list()).toEqual(before);
    }).pipe(Effect.provide(mcpLayer)),
);
