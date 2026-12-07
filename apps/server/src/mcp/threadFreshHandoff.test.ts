import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  GitRefName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { freshHandoff } from "./threadFreshHandoff.ts";

const instanceId = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:fresh-handoff");
const here = EnvironmentId.make("environment:here");
const laptop = EnvironmentId.make("environment:laptop");
const laptopProject = ProjectId.make("project:laptop-t3code");
const repositoryKey = "github.com/example/t3code";

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for these commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestration = ThreadManagement.layer.pipe(
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "fresh-handoff" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
      ServerSettings.layerTest(),
    ),
  ),
);

/** What each test arranged, read by the stubs below. */
const world = {
  projectRoot: "/nonexistent",
  launched: [] as Array<ThreadLaunch.ThreadLaunchInput>,
  forwarded: [] as Array<{
    readonly tool: string;
    readonly environmentId: EnvironmentId;
    readonly params: Record<string, unknown>;
  }>,
};

/** Launches dispatch the real thread.create in the workspace they were given, and start no run. */
const layerLaunches = Layer.effect(
  ThreadLaunch.ThreadLaunchService,
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    return ThreadLaunch.ThreadLaunchService.of({
      launch: (input: ThreadLaunch.ThreadLaunchInput) => {
        world.launched.push(input);
        const strategy = input.workspaceStrategy;
        return threads
          .dispatch({
            type: "thread.create",
            commandId: input.commandId,
            threadId: input.threadId!,
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection,
            runtimeMode: input.runtimeMode,
            interactionMode: input.interactionMode,
            branch:
              strategy.type === "existing_worktree" && strategy.branch !== undefined
                ? GitRefName.make(strategy.branch)
                : null,
            worktreePath: strategy.type === "existing_worktree" ? strategy.worktreePath : null,
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
            ...(input.handedOffFrom === undefined ? {} : { handedOffFrom: input.handedOffFrom }),
            createdBy: input.createdBy,
            creationSource: input.creationSource,
          })
          .pipe(
            Effect.flatMap(() => threads.getThreadProjection(input.threadId!)),
            Effect.map((projection) => ({ threadId: input.threadId!, projection, resumed: false })),
            Effect.orDie,
          );
      },
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"]);
  }),
);

const layerProjects = Layer.mock(ProjectService.ProjectService)({
  getById: (id) =>
    Effect.succeed(
      id === projectId
        ? Option.some({
            id,
            title: "t3code",
            workspaceRoot: world.projectRoot,
            repositoryIdentity: { canonicalKey: repositoryKey } as never,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
            deletedAt: null,
          })
        : Option.none(),
    ),
});

const layerForwarding = Layer.mock(PeerForwarding.PeerForwarding)({
  call: ((
    _scope: unknown,
    tool: { readonly name: string },
    environmentId: EnvironmentId,
    params: Record<string, unknown>,
  ) => {
    world.forwarded.push({ tool: tool.name, environmentId, params });
    if (tool.name === "t3_project_list") {
      return Effect.succeed({
        projects: [
          { id: ProjectId.make("project:laptop-other"), title: "other", repositoryIdentity: null },
          {
            id: laptopProject,
            title: "t3code",
            repositoryIdentity: { canonicalKey: repositoryKey },
          },
        ],
        nextCursor: null,
      });
    }
    return Effect.succeed({
      threadId: ThreadId.make("thread:on-the-laptop"),
      link: "[There](t3-thread://v2/environment:laptop/thread:on-the-laptop)",
      projectId: laptopProject,
      modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus" },
      runId: null,
      status: null,
    });
  }) as never,
});

const layerLinks = Layer.mock(PeerLinks.PeerLinks)({
  get: (environmentId) =>
    Effect.succeed(
      environmentId === laptop
        ? Option.some({ environmentId, label: "Laptop", access: "full-access" } as never)
        : Option.none(),
    ),
});

const layerTools = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(layerLaunches),
  Layer.provideMerge(layerProjects),
  Layer.provideMerge(layerForwarding),
  Layer.provideMerge(layerLinks),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
  Layer.provide(
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([]),
    }),
  ),
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
  Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
  Layer.provide(HandoffTestkit.layerUnused),
  Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-fresh-handoff-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "fresh-handoff", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fresh-handoff", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The `t3` CLI's credential: outside any thread, at full access. */
const cli: McpInvocationContext.McpInvocationScope = {
  environmentId: here,
  requestNamespace: "client:cli",
  thread: undefined,
  client: { sessionId: "cli", label: "t3 CLI", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  linkedEnvironments: true,
};

const handOffFromCallingThread = (threadId: ThreadId, file: string) => {
  const scope: McpInvocationContext.McpInvocationScope = {
    ...cli,
    requestNamespace: "provider:the-caller",
    client: undefined,
    thread: {
      threadId,
      providerSessionId: "session:caller",
      providerInstanceId: instanceId,
    },
  };
  return freshHandoff(scope, { file }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );
};

interface Reply {
  readonly code?: string;
  readonly message?: string;
  readonly threadId?: ThreadId;
  readonly environmentId?: EnvironmentId;
  readonly title?: string;
  readonly link?: string;
}

const handOff = (args: Record<string, unknown>, scope = cli) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) =>
      server.callTool({ name: "t3_thread_fresh_handoff", arguments: args }),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.map((result): Reply & { readonly isError: boolean } => {
      const text = result.content[0];
      return result.isError === true && text?.type === "text"
        ? { isError: true, ...(JSON.parse(text.text) as Reply) }
        : { isError: false, ...(result.structuredContent as Reply) };
    }),
  );

const createSource = (
  id: string,
  workspace: { readonly worktreePath: string; readonly branch: string } | null,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(id);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${id}`),
      threadId,
      projectId,
      title: "Auth refactor",
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "auto-accept-edits",
      interactionMode: "plan",
      branch: workspace === null ? null : GitRefName.make(workspace.branch),
      worktreePath: workspace?.worktreePath ?? null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });

const shellOf = (threadId: ThreadId) =>
  ProjectionStore.ProjectionStoreV2.pipe(
    Effect.flatMap((projections) => projections.getThreadShell(threadId)),
  );

/** A fresh temp folder, with the project root pointed at another one. */
const arrange = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  world.projectRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fresh-handoff-root-" });
  world.launched.length = 0;
  world.forwarded.length = 0;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fresh-handoff-" });
  const write = (name: string, content: string) =>
    Effect.as(fs.writeFileString(path.join(dir, name), content), path.join(dir, name));
  return { dir, write, fs, path };
});

const content = "# Auth refactor\n\nNext: wire the token refresh. Branch feature/auth, pushed.\n";

it.layer(Layer.provideMerge(layerTools, layerOrchestration))("t3_thread_fresh_handoff", (it) => {
  it.effect(
    "starts a fresh thread here in the source's worktree, model and modes, linked both ways",
    () =>
      Effect.gen(function* () {
        const { dir, write } = yield* arrange;
        const source = yield* createSource("thread:local-source", {
          worktreePath: dir,
          branch: "feature/auth",
        });
        const file = yield* write("2026-12-07-auth.md", content);

        const first = yield* handOff({ threadId: source, file });
        assert.isFalse(first.isError, JSON.stringify(first));
        const threadId = first.threadId!;
        assert.notEqual(threadId, source);
        assert.equal(first.environmentId, here);
        assert.equal(first.title, "Auth refactor (cont.)");
        assert.include(first.link, threadId);
        assert.include(first.message, "end your turn");

        assert.lengthOf(world.launched, 1);
        const launch = world.launched[0]!;
        assert.equal(launch.projectId, projectId);
        assert.deepEqual(launch.modelSelection, { instanceId, model: "gpt-5.4" });
        assert.equal(launch.runtimeMode, "auto-accept-edits");
        assert.equal(launch.interactionMode, "plan");
        assert.deepEqual(launch.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: dir,
          branch: "feature/auth",
        });
        assert.isUndefined(launch.parentThreadId);
        const text = launch.initialMessage?.text ?? "";
        assert.include(text, `<handoff-file>\n${content}\n</handoff-file>`);
        assert.include(text, `\`${file}\``);
        assert.include(text, '"Auth refactor"');

        const started = yield* shellOf(threadId);
        assert.deepEqual(started?.handedOffFrom, {
          environmentId: here,
          threadId: source,
          title: "Auth refactor",
          file,
        });
        assert.equal(started?.worktreePath, dir);
        assert.isNull(started?.lineage.parentThreadId);
        assert.deepEqual((yield* shellOf(source))?.handedOffTo, {
          environmentId: here,
          threadId,
          title: "Auth refactor (cont.)",
        });

        // Retried with the same file and content: the same thread, not another.
        const retried = yield* handOff({ threadId: source, file });
        assert.isFalse(retried.isError, JSON.stringify(retried));
        assert.equal(retried.threadId, threadId);
        assert.deepEqual((yield* shellOf(source))?.handedOffTo?.threadId, threadId);

        // The file rewritten is a new handoff, and the source points at the newest one.
        yield* write("2026-12-07-auth.md", `${content}\nAlso: rotate the keys.\n`);
        const rewritten = yield* handOff({ threadId: source, file, title: "Keys" });
        assert.isFalse(rewritten.isError, JSON.stringify(rewritten));
        assert.notEqual(rewritten.threadId, threadId);
        assert.deepEqual((yield* shellOf(source))?.handedOffTo, {
          environmentId: here,
          threadId: rewritten.threadId!,
          title: "Keys",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("resolves a relative file against the worktree, else the project root", () =>
    Effect.gen(function* () {
      const { dir, fs, path } = yield* arrange;
      yield* fs.makeDirectory(path.join(dir, "notes"));
      yield* fs.writeFileString(path.join(dir, "notes", "handoff.md"), content);
      const inWorktree = yield* createSource("thread:relative-worktree", {
        worktreePath: dir,
        branch: "feature/auth",
      });
      const fromWorktree = yield* handOff({ threadId: inWorktree, file: "notes/handoff.md" });
      assert.isFalse(fromWorktree.isError, JSON.stringify(fromWorktree));
      assert.equal(
        (yield* shellOf(fromWorktree.threadId!))?.handedOffFrom?.file,
        path.join(dir, "notes", "handoff.md"),
      );

      yield* fs.writeFileString(path.join(world.projectRoot, "handoff.md"), content);
      const atRoot = yield* createSource("thread:relative-root", null);
      const fromRoot = yield* handOff({ threadId: atRoot, file: "handoff.md" });
      assert.isFalse(fromRoot.isError, JSON.stringify(fromRoot));
      assert.equal(
        (yield* shellOf(fromRoot.threadId!))?.handedOffFrom?.file,
        path.join(world.projectRoot, "handoff.md"),
      );
      assert.deepEqual(world.launched.at(-1)?.workspaceStrategy, { type: "root" });
    }).pipe(Effect.scoped),
  );

  it.effect("accepts a file of exactly 100,000 characters, however many bytes they take", () =>
    Effect.gen(function* () {
      const { write } = yield* arrange;
      const source = yield* createSource("thread:at-the-limit", null);
      for (const [name, body] of [
        ["ascii.md", "a".repeat(100_000)],
        ["accented.md", "é".repeat(100_000)],
        ["cjk.md", "漢".repeat(100_000)],
      ] as const) {
        const file = yield* write(name, body);
        const reply = yield* handOff({ threadId: source, file });
        assert.isFalse(reply.isError, `${name}: ${reply.message}`);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a missing, empty, oversized or non-file handoff and starts nothing", () =>
    Effect.gen(function* () {
      const { dir, write, path } = yield* arrange;
      const source = yield* createSource("thread:refused", null);
      const cases = [
        ["missing", path.join(dir, "never-written.md"), "does not exist"],
        ["empty", yield* write("empty.md", ""), "is empty"],
        ["blank", yield* write("blank.md", "  \n\t\n"), "is empty"],
        ["one over the limit", yield* write("long.md", "a".repeat(100_001)), "100,000"],
        ["far over the limit", yield* write("huge.md", "a".repeat(400_000)), "100,000"],
        ["a directory", dir, "is not a file"],
      ] as const;
      for (const [name, file, reason] of cases) {
        const reply = yield* handOff({ threadId: source, file });
        assert.isTrue(reply.isError, name);
        assert.equal(reply.code, "invalid_request", name);
        assert.include(reply.message, file, name);
        assert.include(reply.message, reason, name);
      }
      assert.lengthOf(world.launched, 0);
      assert.isUndefined((yield* shellOf(source))?.handedOffTo);
    }).pipe(Effect.scoped),
  );

  it.effect("needs a thread to hand off, and one that exists", () =>
    Effect.gen(function* () {
      const { write } = yield* arrange;
      const file = yield* write("handoff.md", content);
      const unnamed = yield* handOff({ file });
      assert.equal(unnamed.code, "invalid_request");
      assert.equal(unnamed.message, "Pass threadId: there is no calling thread.");
      const unknown = yield* handOff({ threadId: "thread:never-created", file });
      assert.equal(unknown.code, "thread_not_found");
      assert.lengthOf(world.launched, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("hands off the calling thread when no threadId is given", () =>
    Effect.gen(function* () {
      const { fs, path } = yield* arrange;
      const source = yield* createSource("thread:the-caller", null);
      const file = path.join(world.projectRoot, "handoff.md");
      yield* fs.writeFileString(file, content);
      const started = yield* handOffFromCallingThread(source, file);
      assert.equal((yield* shellOf(started.threadId))?.handedOffFrom?.threadId, source);
      assert.equal((yield* shellOf(source))?.handedOffTo?.threadId, started.threadId);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["an existing file outside the workspace", "outside.md"],
    ["a nonexistent file outside the workspace", "missing.md"],
    ["a symlink to a file outside the workspace", "proj/link.md"],
    ["a file in a directory sharing the worktree's path prefix", "proj-other/handoff.md"],
  ] as const)("refuses %s for a limited caller", ([, relativeFile]) =>
    Effect.gen(function* () {
      const { dir, fs, path, write } = yield* arrange;
      const worktree = path.join(dir, "proj");
      yield* fs.makeDirectory(worktree);
      yield* fs.makeDirectory(path.join(dir, "proj-other"));
      const outside = yield* write("outside.md", content);
      yield* write("proj-other/handoff.md", content);
      yield* fs.symlink(outside, path.join(worktree, "link.md"));
      const source = yield* createSource("thread:limited-source", {
        worktreePath: worktree,
        branch: "feature/auth",
      });
      const threads = yield* ThreadManagement.ThreadManagementService;
      using dispatch = vi.spyOn(threads, "dispatch");

      const error = yield* Effect.flip(
        handOffFromCallingThread(source, path.join(dir, relativeFile)),
      );

      assert.equal(error.code, "invalid_request");
      assert.equal(
        error.message,
        "The handoff file must be inside this thread's worktree, its project root, or the RuCode home's handoffs folder unless the caller has full access. Save it in one of them and call again.",
      );
      assert.lengthOf(world.launched, 0);
      assert.isFalse(
        dispatch.mock.calls.some(([command]) => command.type === "thread.handed-off.record"),
      );
      assert.isUndefined((yield* shellOf(source))?.handedOffTo);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts a file inside the worktree for a limited caller", () =>
    Effect.gen(function* () {
      const { dir, write } = yield* arrange;
      const source = yield* createSource("thread:worktree-source", {
        worktreePath: dir,
        branch: "feature/auth",
      });
      const file = yield* write("handoff.md", content);

      const started = yield* handOffFromCallingThread(source, file);

      assert.lengthOf(world.launched, 1);
      assert.equal(world.launched[0]?.threadId, started.threadId);
      assert.include(world.launched[0]?.initialMessage?.text, content);
    }).pipe(Effect.scoped),
  );

  it.effect("accepts a file in the server's handoffs folder for a limited caller", () =>
    Effect.gen(function* () {
      const { dir, fs, path } = yield* arrange;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const handoffs = path.join(baseDir, "handoffs");
      yield* fs.makeDirectory(handoffs, { recursive: true });
      const file = path.join(handoffs, "2026-12-07-limited.md");
      yield* fs.writeFileString(file, content);
      const source = yield* createSource("thread:handoffs-folder-source", {
        worktreePath: path.join(dir, "elsewhere"),
        branch: "feature/auth",
      });

      const started = yield* handOffFromCallingThread(source, file);

      assert.lengthOf(world.launched, 1);
      assert.equal(world.launched[0]?.threadId, started.threadId);
      assert.include(world.launched[0]?.initialMessage?.text, content);
      assert.equal((yield* shellOf(started.threadId))?.handedOffFrom?.file, file);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a symlink in the handoffs folder that points outside for a limited caller",
    () =>
      Effect.gen(function* () {
        const { fs, path, write } = yield* arrange;
        const { baseDir } = yield* ServerConfig.ServerConfig;
        const handoffs = path.join(baseDir, "handoffs");
        yield* fs.makeDirectory(handoffs, { recursive: true });
        const outside = yield* write("secret.md", content);
        const link = path.join(handoffs, "2026-12-07-escape.md");
        yield* fs.symlink(outside, link);
        const source = yield* createSource("thread:handoffs-symlink-source", null);
        const threads = yield* ThreadManagement.ThreadManagementService;
        using dispatch = vi.spyOn(threads, "dispatch");

        const error = yield* Effect.flip(handOffFromCallingThread(source, link));

        assert.equal(error.code, "invalid_request");
        assert.include(error.message, "handoffs folder");
        assert.lengthOf(world.launched, 0);
        assert.isFalse(
          dispatch.mock.calls.some(([command]) => command.type === "thread.handed-off.record"),
        );
        assert.isUndefined((yield* shellOf(source))?.handedOffTo);
      }).pipe(Effect.scoped),
  );

  it.effect("accepts a file outside the workspace for a full-access caller", () =>
    Effect.gen(function* () {
      const { write } = yield* arrange;
      const source = yield* createSource("thread:full-access-source", null);
      const file = yield* write("handoff.md", content);

      const reply = yield* handOff({ threadId: source, file });

      assert.isFalse(reply.isError, JSON.stringify(reply));
      assert.lengthOf(world.launched, 1);
      assert.include(world.launched[0]?.initialMessage?.text, content);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "starts it on a linked machine through t3_thread_launch, without this machine's model",
    () =>
      Effect.gen(function* () {
        const { dir, write } = yield* arrange;
        const source = yield* createSource("thread:remote-source", {
          worktreePath: dir,
          branch: "feature/auth",
        });
        const file = yield* write("handoff.md", content);
        const reply = yield* handOff({ threadId: source, file, targetEnvironmentId: laptop });
        assert.isFalse(reply.isError, JSON.stringify(reply));
        assert.equal(reply.threadId, "thread:on-the-laptop");
        assert.equal(reply.environmentId, laptop);
        assert.equal(reply.link, "[There](t3-thread://v2/environment:laptop/thread:on-the-laptop)");
        assert.lengthOf(world.launched, 0);

        const launches = world.forwarded.filter(({ tool }) => tool === "t3_thread_launch");
        assert.lengthOf(launches, 1);
        const { environmentId, params } = launches[0]!;
        assert.equal(environmentId, laptop);
        // Matched by repository, as the project with this thread's repository there.
        assert.equal(params.projectId, laptopProject);
        assert.equal(params.title, "Auth refactor (cont.)");
        assert.notProperty(params, "modelSelection");
        assert.deepEqual(params.handedOffFrom, {
          environmentId: here,
          threadId: source,
          title: "Auth refactor",
          file,
        });
        assert.include(params.message as string, `<handoff-file>\n${content}\n</handoff-file>`);
        assert.include(params.message as string, "that path does not exist here");
        assert.match(params.clientRequestId as string, /^fresh-handoff:[0-9a-f]{32}$/);

        assert.deepEqual((yield* shellOf(source))?.handedOffTo, {
          environmentId: laptop,
          threadId: ThreadId.make("thread:on-the-laptop"),
          title: "Auth refactor (cont.)",
        });

        // A named project there is used as named, with no lookup.
        world.forwarded.length = 0;
        const named = yield* handOff({
          threadId: source,
          file,
          targetEnvironmentId: laptop,
          targetProjectId: "project:laptop-other",
        });
        assert.isFalse(named.isError, JSON.stringify(named));
        assert.deepEqual(
          world.forwarded.map(({ tool, params }) => [tool, params.projectId]),
          [["t3_thread_launch", "project:laptop-other"]],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("handing the same file to a second target records the second one", () =>
    Effect.gen(function* () {
      const { dir, write } = yield* arrange;
      const source = yield* createSource("thread:two-targets", {
        worktreePath: dir,
        branch: "feature/auth",
      });
      const file = yield* write("handoff.md", content);

      const local = yield* handOff({ threadId: source, file });
      assert.isFalse(local.isError, JSON.stringify(local));
      assert.equal((yield* shellOf(source))?.handedOffTo?.threadId, local.threadId);

      const remote = yield* handOff({ threadId: source, file, targetEnvironmentId: laptop });
      assert.isFalse(remote.isError, JSON.stringify(remote));
      assert.deepEqual((yield* shellOf(source))?.handedOffTo, {
        environmentId: laptop,
        threadId: ThreadId.make("thread:on-the-laptop"),
        title: "Auth refactor (cont.)",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("a target of this machine's own id starts the thread here", () =>
    Effect.gen(function* () {
      const { write } = yield* arrange;
      const source = yield* createSource("thread:own-id", null);
      const file = yield* write("handoff.md", content);
      const reply = yield* handOff({ threadId: source, file, targetEnvironmentId: here });
      assert.isFalse(reply.isError, JSON.stringify(reply));
      assert.equal(reply.environmentId, here);
      assert.lengthOf(world.launched, 1);
      assert.lengthOf(world.forwarded, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a machine that is not linked, or any while links are off", () =>
    Effect.gen(function* () {
      const { write } = yield* arrange;
      const source = yield* createSource("thread:unlinked", null);
      const file = yield* write("handoff.md", content);
      const unlinked = yield* handOff({
        threadId: source,
        file,
        targetEnvironmentId: "environment:stranger",
      });
      assert.equal(unlinked.code, "invalid_request");
      assert.include(unlinked.message, "not linked to environment:stranger");
      const off = yield* handOff(
        { threadId: source, file, targetEnvironmentId: laptop },
        { ...cli, linkedEnvironments: false },
      );
      assert.equal(off.code, "invalid_request");
      assert.include(off.message, "Linked environments is off");
      assert.lengthOf(world.forwarded, 0);
      assert.lengthOf(world.launched, 0);
      assert.isUndefined((yield* shellOf(source))?.handedOffTo);
    }).pipe(Effect.scoped),
  );
});
