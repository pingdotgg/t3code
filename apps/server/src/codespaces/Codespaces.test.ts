import { codespaceWorkspaceRoot } from "@t3tools/contracts";
import { makeWorkspaceReservations } from "./WorkspaceReservations.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CodespacesError,
  type CodespacesConfiguration,
  type CodespacesOperation,
  CodespacesRunInput,
  EnvironmentId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitHubRest from "@t3tools/source-control-github/server/GitHubRest";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as GitHubCredentials from "@t3tools/source-control-github/server/GitHubCredentials";
import * as Codespaces from "./Codespaces.ts";
import * as CodespacesHost from "./CodespacesHost.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CodespacesWorkspace from "./CodespacesWorkspace.ts";
import * as FileSystem from "effect/FileSystem";
import { ProjectId } from "@t3tools/contracts";

const configuration: CodespacesConfiguration = {
  releaseBaseUrl: "https://github.com/example/fork/releases/download",
  archiveVersion: "0.0.46",
  remoteScriptPath: "",
  publicUrlTemplate: "https://{name}.example.com",
  networkAccess: false,
  agentAccessEnabled: false,
};
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const requestKey = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ account: Schema.String, input: CodespacesRunInput })),
);
const raw = (id = 1, state = "Available") => ({
  id,
  name: `test-space-${id}`,
  display_name: `Test ${id}`,
  repository: { full_name: "example/fork" },
  git_status: { ref: "main" },
  state,
  machine: { name: "standardLinux32gb" },
  web_url: "https://github.com/codespaces",
  idle_timeout_minutes: 30,
  retention_period_minutes: 1440,
});
const managed = {
  name: "test-space-1",
  account: "example",
  codespaceId: 1,
  environmentId: EnvironmentId.make("codespace-env"),
  localPort: 12345,
  remotePort: 3773,
  workspacePath: "/workspaces/fork",
  connected: true,
};
const testProjectId = ProjectId.make("project-test");
const create: CodespacesRunInput = {
  action: "create",
  clientRequestId: "create-request-1",
  repository: "example/fork",
  projectId: ProjectId.make("project-test"),
  ref: "main",
  devcontainerPath: ".devcontainer/devcontainer.json",
  machine: "standardLinux32gb",
  idleTimeoutMinutes: 30,
  retentionDays: 1,
};

function harness(
  overrides: {
    singleProject?: boolean;
    rest?: GitHubRest.GitHubRest["Service"]["rest"];
    connect?: CodespacesHost.CodespacesHost["Service"]["connect"];
    prepareProject?: CodespacesHost.CodespacesHost["Service"]["prepareProject"];
    prepareStop?: CodespacesHost.CodespacesHost["Service"]["prepareStop"];
    saved?: Uint8Array;
    devcontainerEntries?: string[];
    hasDevcontainer?: boolean;
    origin?: string;
    head?: string;
    remoteFolderExists?: boolean;
    bindings?: ReadonlyArray<CodespacesWorkspace.WorkspaceBinding>;
    deletedProjects?: ReadonlyArray<{ projectId: ProjectId; workspaceRoot: string }>;
    beforeBind?: () => Effect.Effect<void, CodespacesError>;
    threads?: ReadonlyArray<
      Pick<
        OrchestrationV2ThreadShell,
        | "id"
        | "projectId"
        | "status"
        | "activityRunStatus"
        | "pendingRuntimeRequest"
        | "codespaceName"
      >
    >;
  } = {},
) {
  const reservations = makeWorkspaceReservations();
  let bindings = overrides.bindings
    ? [...overrides.bindings]
    : [{ projectId: "project-test", localRoot: "/workspace/fork", name: "test-space-1" }];
  bindings = bindings.map((binding) => ({
    ...binding,
    hostRoot: binding.hostRoot ?? binding.localRoot,
    localRoot: binding.hostRoot
      ? binding.localRoot
      : codespaceWorkspaceRoot(binding.localRoot, binding.name),
  }));
  const requests: GitHubRest.GitHubRestInput[] = [];
  const targetEvents: string[] = [];
  const pinnedTokens: string[] = [];
  let account = "example";
  let token = "first-token";
  let state = "Available";
  let connects = 0;
  let prepares = 0;
  let remoteInspections = 0;
  let disconnects = 0;
  let rebuilds = 0;
  let threads = (overrides.threads ?? []).map((thread) => ({
    ...thread,
    codespaceName: thread.codespaceName === undefined ? managed.name : thread.codespaceName,
  }));
  const stored = new Map<string, Uint8Array>(
    overrides.saved ? [["codespaces-controller-v1", overrides.saved]] : [],
  );
  const rest: GitHubRest.GitHubRest["Service"]["rest"] = (input) =>
    Effect.gen(function* () {
      requests.push(input);
      const credential = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      if (credential) pinnedTokens.push(Redacted.value(credential.token));
      if (input.path.includes("/machines"))
        return {
          status: 200,
          headers: {},
          body: json({
            machines: [
              {
                name: "standardLinux32gb",
                display_name: "4 cores",
                cpus: 4,
                memory_in_bytes: 32000000,
              },
            ],
          }),
          truncated: false,
          invalidUtf8: false,
        };
      if (input.path.includes("/devcontainers"))
        return {
          status: 200,
          headers: {},
          body: json({ devcontainers: [{ path: ".devcontainer/devcontainer.json" }] }),
          truncated: false,
          invalidUtf8: false,
        };
      if (overrides.rest) return yield* overrides.rest(input);
      if (input.path.endsWith("/stop")) state = "Shutdown";
      const body =
        input.path === "user"
          ? { login: account }
          : input.path.startsWith("user/codespaces?")
            ? { codespaces: [raw(1, state)] }
            : ["repos/github/codespaces-blank", "repos/example/fork"].includes(input.path)
              ? { id: 42 }
              : raw(1, state);
      return { status: 200, headers: {}, body: json(body), truncated: false, invalidUtf8: false };
    });
  const layer = Codespaces.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.ServerConfig.pipe(
          Effect.map((config) => ({ ...config, singleProject: overrides.singleProject ?? false })),
          Layer.effect(ServerConfig.ServerConfig),
          Layer.provide(
            ServerConfig.layerTest("/workspace/fork", { prefix: "codespaces-controller-test-" }),
          ),
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({}),
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: (path) =>
              path.includes(".sh/devcontainer.json")
                ? Effect.die("Tried to inspect a configuration inside a file")
                : Effect.succeed(
                    overrides.hasDevcontainer !== false &&
                      (path === "/workspace/fork/.devcontainer" ||
                        path === "/workspace/fork/.devcontainer/devcontainer.json" ||
                        path === "/workspace/fork/.devcontainer/fork-update/devcontainer.json"),
                  ),
            readDirectory: () => Effect.succeed(overrides.devcontainerEntries ?? []),
            stat: (path) =>
              Effect.succeed({
                type: path.endsWith(".sh") ? "File" : "Directory",
              } as FileSystem.File.Info),
          }),
        ),
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          get: (projectId: ProjectId) =>
            overrides.deletedProjects?.some((row) => row.projectId === projectId)
              ? Effect.succeedNone
              : Effect.succeedSome({ workspaceRoot: "/workspace/fork" }),
          list: ({
            projectIds,
            includeDeleted,
          }: {
            projectIds: readonly ProjectId[];
            includeDeleted?: boolean;
          }) =>
            Effect.succeed(
              projectIds
                .map((projectId) => {
                  const deleted = overrides.deletedProjects?.find(
                    (row) => row.projectId === projectId,
                  );
                  return {
                    projectId,
                    workspaceRoot: deleted?.workspaceRoot ?? "/workspace/fork",
                    deletedAt: deleted ? "2026-10-08T00:00:00Z" : null,
                  };
                })
                .filter((row) => includeDeleted || row.deletedAt === null),
            ),
        } as unknown as ProjectStore.ProjectStoreV2["Service"]),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          getShellSnapshot: () => Effect.sync(() => ({ threads })),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
        Layer.succeed(VcsProcess.VcsProcess, {
          run: (input) =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: input.args.includes("origin")
                ? (overrides.origin ?? "https://github.com/example/fork.git")
                : input.args.includes("--verify")
                  ? (overrides.head ?? "main")
                  : "main",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        }),
        Layer.succeed(CodespacesWorkspace.CodespacesWorkspace, {
          wasRemote: () => Effect.succeed(false),
          bindings: Effect.sync(() => bindings),
          acquireWork: reservations.acquireWork,
          reserve: ({ id, projectId, name, extend }) => {
            const names = new Set(name ? [name] : []);
            for (const binding of bindings)
              if (binding.projectId === projectId) names.add(binding.name);
            const projects = new Set(projectId ? [projectId] : []);
            for (const binding of bindings)
              if (names.has(binding.name)) projects.add(binding.projectId);
            return reservations
              .reserve(id, [...projects], [...names], extend)
              .pipe(Effect.as([...projects]));
          },
          bind: (binding, _reservation, previousProjectId) =>
            Effect.suspend(() => overrides.beforeBind?.() ?? Effect.void).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  targetEvents.push("bind:" + binding.name);
                  bindings = [
                    ...bindings.filter((entry) =>
                      binding.name === null
                        ? entry.projectId !== binding.projectId
                        : entry.name !== binding.name ||
                          (entry.projectId !== binding.projectId &&
                            entry.projectId !== previousProjectId),
                    ),
                    ...(binding.name === null ? [] : [binding]),
                  ];
                }),
              ),
            ),
          lookup: (cwd) =>
            Effect.sync(() => {
              const binding = bindings.find((entry) => entry.localRoot === cwd);
              return binding ? { ...binding, executor: null, remoteCwd: null } : null;
            }),
          disconnect: () => Effect.void,
          register: () => Effect.void,
          stageAttachment: () => Effect.die("Unexpected attachment staging"),
          openAsset: () => Effect.die("Unexpected asset streaming"),
          call: <A>(cwd: string) => {
            remoteInspections++;
            return bindings.some((binding) => binding.localRoot === cwd)
              ? Effect.succeed((overrides.remoteFolderExists ? { kind: "directory" } : null) as A)
              : Effect.fail(new CodespacesError({ code: "conflict", message: "No binding" }));
          },
        }),
        Layer.mock(TerminalManager.TerminalManager)({
          close: ({ threadId }) =>
            Effect.sync(() => {
              targetEvents.push("close:" + threadId);
            }),
        }),
        Layer.succeed(GitHubRest.GitHubRest, {
          withRepositoryAccount: (_input, effect) => effect,
          rest,
          appCredential: () => Effect.succeedNone,
          credential: () => Effect.succeed({ token: Redacted.make(token), fingerprint: token }),
        }),
        Layer.mock(GitHubCredentials.GitHubCredentials)({
          get: () =>
            Effect.sync(() => ({
              host: "github.com",
              token: Redacted.make(token),
              source: "gh" as const,
              fingerprint: token,
            })),
          invalidate: () => Effect.void,
        }),
        Layer.succeed(ServerSecretStore.ServerSecretStore, {
          get: (key) => Effect.sync(() => Option.fromUndefinedOr(stored.get(key))),
          set: (key, bytes) =>
            Effect.sync(() => {
              stored.set(key, bytes);
            }),
          create: () => Effect.die("Unexpected create"),
          getOrCreateRandom: () => Effect.die("Unexpected random secret"),
          remove: (key) =>
            Effect.sync(() => {
              stored.delete(key);
            }),
        }),
        Layer.succeed(CodespacesHost.CodespacesHost, {
          connect: (...args) =>
            Effect.sync(() => {
              connects++;
            }).pipe(
              Effect.andThen(
                overrides.connect ? overrides.connect(...args) : Effect.succeed(managed),
              ),
            ),
          prepareProject: (input) => {
            prepares++;
            return overrides.prepareProject
              ? overrides.prepareProject(input)
              : Effect.succeed({ remoteRoot: "/workspaces/fork", setupWarning: null });
          },
          prepareStop: overrides.prepareStop ?? (() => Effect.void),
          disconnect: () =>
            Effect.sync(() => {
              disconnects++;
            }),
          rebuild: () =>
            Effect.sync(() => {
              rebuilds++;
            }),
          startProjectHost: (environment) =>
            Effect.succeed({
              ...environment,
              environmentId: managed.environmentId,
              connected: true,
            }),
          pair: () =>
            Effect.succeed({
              environmentId: managed.environmentId,
              label: "test",
              httpBaseUrl: "http://127.0.0.1:12345",
              pairingCode: "one-time-code",
              workspacePath: managed.workspacePath,
            }),
          disconnected: Stream.empty,
        }),
      ),
    ),
  );
  return {
    layer,
    acquireWork: reservations.acquireWork,
    requests,
    pinnedTokens,
    targetEvents,
    connects: () => connects,
    prepares: () => prepares,
    remoteInspections: () => remoteInspections,
    disconnects: () => disconnects,
    rebuilds: () => rebuilds,
    threads: (value: NonNullable<typeof overrides.threads>) => {
      threads = value.map((thread) => ({
        ...thread,
        codespaceName: thread.codespaceName === undefined ? managed.name : thread.codespaceName,
      }));
    },
    saved: () => stored.get("codespaces-controller-v1")!,
    account: (value: string) => {
      account = value;
      token = "second-token";
    },
  };
}

it.effect("keeps workspace-only operations unavailable on a dedicated project host", () => {
  const test = harness({ singleProject: true });
  return Effect.gen(function* () {
    const service = yield* Codespaces.Codespaces;
    const failure = yield* Effect.flip(service.run(create));
    expect(failure.message).toContain("runs its own checkout");
    expect(test.requests).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

const completed = (service: Codespaces.Codespaces["Service"], id: string) =>
  service.changes.pipe(
    Stream.map((snapshot) =>
      snapshot.operations.find((operation) => operation.clientRequestId === id),
    ),
    Stream.filter(
      (operation): operation is CodespacesOperation =>
        operation !== undefined && operation.status !== "running",
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe("Codespaces controller", () => {
  it.effect("creates and reuses a repository-backed host only for the saved project", () => {
    const test = harness({ bindings: [] });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      const request = { ...create, projectHost: true };
      yield* service.run(request);
      expect((yield* completed(service, request.clientRequestId)).status).toBe("succeeded");
      expect(
        test.requests.find(({ method, path }) => method === "POST" && path === "user/codespaces")
          ?.body,
      ).toMatchObject({ repository_id: 42, ref: "main", multi_repo_permissions_opt_out: true });
      expect(test.requests.some(({ path }) => path === "repos/github/codespaces-blank")).toBe(
        false,
      );
      const saved = (yield* service.snapshot).environments[0];
      expect(saved).toMatchObject({
        hostProjectId: testProjectId,
        hostRepository: "example/fork",
        hostNumber: 1,
        environmentId: managed.environmentId,
        connected: true,
      });
      expect((yield* service.snapshot).projectBindings).toEqual([]);
      const wrongProject = ProjectId.make("other-project");
      const connect = {
        action: "connect" as const,
        name: managed.name,
        clientRequestId: "host-connect-1",
      };
      expect(
        (yield* service.run({ ...connect, projectId: wrongProject }).pipe(Effect.flip)).code,
      ).toBe("conflict");
      expect(
        (yield* service.bind({ projectId: wrongProject, name: managed.name }).pipe(Effect.flip))
          .code,
      ).toBe("conflict");
      yield* service.run({ ...connect, projectId: testProjectId });
      expect((yield* completed(service, connect.clientRequestId)).status).toBe("succeeded");
      expect((yield* service.snapshot).environments[0]).toEqual(saved);
      expect(test.connects()).toBe(0);
      expect(test.prepares()).toBe(0);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect.each([
    ["connect", false, false],
    ["bind", false, false],
    ["connect", true, false],
    ["bind", true, false],
    ["connect", true, true],
    ["bind", true, true],
  ] as const)(
    "revalidates the saved project folder on %s with remote folder present %s and local folder moved %s",
    ([action, remoteFolderExists, localFolderMoved]) => {
      const test = harness({
        head: remoteFolderExists && !localFolderMoved ? "" : "main",
        remoteFolderExists,
        bindings: [
          {
            projectId: testProjectId,
            localRoot: localFolderMoved ? "/workspace/old-folder" : "/workspace/fork",
            name: managed.name,
            remoteRoot: "/workspaces/stale-folder",
          },
        ],
        prepareProject: () =>
          Effect.succeed({ remoteRoot: "/workspaces/recovered-folder", setupWarning: null }),
      });
      return Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.run({
          action: "connect",
          name: managed.name,
          clientRequestId: "connect-computer",
          ...(action === "connect" ? { projectId: testProjectId } : {}),
        });
        expect((yield* completed(service, "connect-computer")).status).toBe("succeeded");
        if (action === "bind")
          yield* service.bind({ projectId: testProjectId, name: managed.name });
        expect(
          (yield* service.project({ projectId: testProjectId, name: managed.name })).workspacePath,
        ).toBe(remoteFolderExists ? "/workspaces/stale-folder" : "/workspaces/recovered-folder");
      }).pipe(Effect.provide(test.layer));
    },
  );
  it.effect("completed connect retries bypass new-operation checks while work is active", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      const input = {
        action: "connect" as const,
        projectId: testProjectId,
        name: managed.name,
        clientRequestId: "completed-connect",
      };
      yield* service.run(input);
      const finished = yield* completed(service, input.clientRequestId);
      expect(finished.status).toBe("succeeded");
      test.threads([
        {
          id: ThreadId.make("now-busy"),
          projectId: testProjectId,
          status: "running",
          activityRunStatus: "running",
          pendingRuntimeRequest: null,
        },
      ]);
      const requestCount = test.requests.length;
      expect(yield* service.run(input)).toEqual(finished);
      expect(test.requests.slice(requestCount).every((request) => request.path === "user")).toBe(
        true,
      );
      expect(test.connects()).toBe(1);
      expect((yield* service.run({ ...input, name: "other-space" }).pipe(Effect.flip)).code).toBe(
        "conflict",
      );
      test.account("other-account");
      expect((yield* service.run(input).pipe(Effect.flip)).code).toBe("conflict");
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("failed reconnect clears the controller's previous connected status", () => {
    let fail = false;
    const test = harness({
      connect: () =>
        fail
          ? Effect.fail(new CodespacesError({ code: "bootstrap", message: "replacement failed" }))
          : Effect.succeed(managed),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.run({
        action: "connect",
        projectId: testProjectId,
        name: managed.name,
        clientRequestId: "first-connect",
      });
      yield* completed(service, "first-connect");
      expect((yield* service.snapshot).environments[0]?.connected).toBe(true);
      fail = true;
      yield* service.run({
        action: "connect",
        projectId: testProjectId,
        name: managed.name,
        clientRequestId: "replacement-connect",
      });
      expect((yield* completed(service, "replacement-connect")).status).toBe("failed");
      expect((yield* service.snapshot).environments[0]?.connected).toBe(false);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("reconnect refuses to restart a workspace used by another project", () => {
    const test = harness({
      bindings: [
        { projectId: "project-test", localRoot: "/workspace/fork", name: managed.name },
        { projectId: "other-project", localRoot: "/workspace/other", name: managed.name },
      ],
      threads: [
        {
          id: ThreadId.make("busy-other"),
          projectId: ProjectId.make("other-project"),
          status: "running",
          activityRunStatus: "running",
          pendingRuntimeRequest: null,
        },
      ],
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      const denied = yield* service
        .run({
          action: "connect",
          projectId: testProjectId,
          name: managed.name,
          clientRequestId: "shared-connect",
        })
        .pipe(Effect.flip);
      expect(denied.code).toBe("conflict");
      expect(test.connects()).toBe(0);
      expect(test.targetEvents).toEqual([]);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("lifecycle excludes new work and binding changes through remote waits", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const test = harness({
        connect: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(managed),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.run({
          action: "connect",
          projectId: testProjectId,
          name: managed.name,
          clientRequestId: "reserved-connect",
        });
        yield* Deferred.await(entered);
        expect((yield* test.acquireWork(testProjectId).pipe(Effect.scoped, Effect.flip)).code).toBe(
          "busy",
        );
        expect(
          (yield* service.bind({ projectId: testProjectId, name: managed.name }).pipe(Effect.flip))
            .code,
        ).toBe("busy");
        expect(
          (yield* service.run({ ...create, clientRequestId: "competing-create" }).pipe(Effect.flip))
            .code,
        ).toBe("busy");
        yield* Deferred.succeed(release, undefined);
        yield* completed(service, "reserved-connect");
        yield* test.acquireWork(testProjectId).pipe(Effect.scoped);
        yield* service.bind({ projectId: testProjectId, name: null });
      }).pipe(Effect.provide(test.layer));
    }),
  );

  it.effect("failed lifecycle releases project and target reservations", () => {
    const test = harness({
      connect: () =>
        Effect.fail(new CodespacesError({ code: "bootstrap", message: "fixture failure" })),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.run({
        action: "connect",
        projectId: testProjectId,
        name: managed.name,
        clientRequestId: "failed-connect",
      });
      expect((yield* completed(service, "failed-connect")).status).toBe("failed");
      yield* service.run({
        action: "connect",
        projectId: testProjectId,
        name: managed.name,
        clientRequestId: "retry-connect",
      });
      expect((yield* completed(service, "retry-connect")).status).toBe("failed");
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("loads account and inventory concurrently on first open", () =>
    Effect.gen(function* () {
      const accountStarted = yield* Deferred.make<void>();
      const inventoryStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const test = harness({
        rest: (input) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(
              input.path === "user" ? accountStarted : inventoryStarted,
              undefined,
            );
            yield* Deferred.await(release);
            return {
              status: 200,
              headers: {},
              body: json(input.path === "user" ? { login: "example" } : { codespaces: [] }),
              truncated: false,
              invalidUtf8: false,
            };
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        const loading = yield* Effect.forkChild(service.list);
        yield* Deferred.await(accountStarted);
        yield* Deferred.await(inventoryStarted);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(loading)).toEqual({ account: "example", codespaces: [] });
      }).pipe(Effect.provide(test.layer));
    }),
  );
  it.effect(
    "rejects thread management of another project's Codespace before GitHub mutation",
    () => {
      const test = harness();
      return Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        for (const action of ["stop", "delete", "update", "start", "connect", "rebuild"] as const) {
          const result = yield* service
            .run(
              {
                action,
                name: "another-project-space",
                projectId: ProjectId.make("project-test"),
                clientRequestId: "scope-" + action,
              },
              ProjectId.make("project-test"),
            )
            .pipe(Effect.result);
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure") expect(result.failure.code).toBe("permission");
        }
        expect(test.requests).toEqual([]);
      }).pipe(Effect.provide(test.layer));
    },
  );

  it.effect("rejects thread destruction of a computer shared with another project", () => {
    const test = harness({
      bindings: [
        { projectId: "project-test", localRoot: "/workspace/fork", name: "test-space-1" },
        { projectId: "project-other", localRoot: "/workspace/other", name: "test-space-1" },
      ],
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      for (const action of ["stop", "delete", "rebuild"] as const) {
        const result = yield* service
          .run(
            {
              action,
              name: "test-space-1",
              projectId: testProjectId,
              clientRequestId: "shared-scope-" + action,
            },
            testProjectId,
          )
          .pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure.code).toBe("permission");
      }
      expect(test.requests).toEqual([]);
      expect(test.disconnects()).toBe(0);
      expect(test.rebuilds()).toBe(0);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("prepares cloud checkout while a host turn runs", () => {
    const threads: Array<
      Pick<
        OrchestrationV2ThreadShell,
        "id" | "projectId" | "status" | "pendingRuntimeRequest" | "codespaceName"
      >
    > = [];
    const test = harness({
      threads,
      rest: (input) =>
        Effect.sync(() => {
          if (input.path === "user/codespaces" && input.method === "POST")
            threads.push({
              id: ThreadId.make("new-local-turn"),
              codespaceName: null,
              projectId: ProjectId.make("project-test"),
              status: "running",
              pendingRuntimeRequest: null,
            });
          return {
            status: 200,
            headers: {},
            body: json(
              input.path === "user"
                ? { login: "example" }
                : ["repos/github/codespaces-blank", "repos/example/fork"].includes(input.path)
                  ? { id: 42 }
                  : raw(),
            ),
            truncated: false,
            invalidUtf8: false,
          };
        }),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.run(create);
      const operation = yield* completed(service, create.clientRequestId);
      expect(operation.status).toBe("succeeded");
      expect(operation.name).toBe("test-space-1");
      expect(test.targetEvents).toEqual(["bind:test-space-1"]);
      expect(test.connects()).toBe(1);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("keeps an attached Codespace exclusive to its project", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      const projectId = ProjectId.make("other-project");
      expect((yield* service.snapshot).projectBindings).toEqual([
        { projectId: testProjectId, name: managed.name },
      ]);
      const bindError = yield* service.bind({ projectId, name: managed.name }).pipe(Effect.flip);
      expect(bindError.code).toBe("conflict");
      for (const action of ["start", "connect", "rebuild"] as const) {
        const failure = yield* service
          .run({ action, name: managed.name, projectId, clientRequestId: `exclusive-${action}` })
          .pipe(Effect.flip);
        expect(failure.code).toBe("conflict");
      }
      expect(test.prepares()).toBe(0);
      expect(test.connects()).toBe(0);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("reclaims a deleted project's remote checkout when its folder is re-added", () => {
    const projectId = ProjectId.make("readded-project");
    const test = harness({
      bindings: [
        {
          projectId: testProjectId,
          name: managed.name,
          localRoot: "/workspace/fork",
          remoteRoot: "/workspaces/original-with-edits",
        },
      ],
      deletedProjects: [{ projectId: testProjectId, workspaceRoot: "/workspace/fork" }],
      remoteFolderExists: true,
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      expect(yield* service.project({ projectId })).toMatchObject({
        reclaimableNames: [managed.name],
      });
      const clientRequestId = "reclaim-connect";
      yield* service.run({ action: "connect", name: managed.name, projectId, clientRequestId });
      expect((yield* completed(service, clientRequestId)).status).toBe("succeeded");
      expect((yield* service.snapshot).projectBindings).toEqual([
        { name: managed.name, projectId },
      ]);
      expect(yield* service.project({ projectId, name: managed.name })).toMatchObject({
        workspacePath: "/workspaces/original-with-edits",
      });
      expect(test.prepares()).toBe(0);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("reuses the original project folder after an interrupted creation", () => {
    const projectId = ProjectId.make("readded-project");
    const test = harness({
      bindings: [],
      deletedProjects: [{ projectId: testProjectId, workspaceRoot: "/workspace/fork" }],
      saved: new TextEncoder().encode(
        json({
          configuration,
          environments: [],
          requests: {},
          operations: [
            {
              projectId: testProjectId,
              clientRequestId: create.clientRequestId,
              action: "create",
              name: managed.name,
              status: "failed",
              stage: "interrupted",
              message: "Interrupted",
              createdAt: "2026-10-08T00:00:00Z",
            },
          ],
        }),
      ),
      prepareProject: (input) =>
        Effect.sync(() => {
          expect(input.projectId).toBe(testProjectId);
          return { remoteRoot: "/workspaces/original", setupWarning: null };
        }),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      expect(yield* service.project({ projectId })).toMatchObject({
        reclaimableNames: [managed.name],
      });
      const clientRequestId = "reclaim-interrupted";
      yield* service.run({ action: "connect", name: managed.name, projectId, clientRequestId });
      expect((yield* completed(service, clientRequestId)).status).toBe("succeeded");
      expect(test.prepares()).toBe(1);
      expect((yield* service.snapshot).projectBindings).toEqual([
        { name: managed.name, projectId },
      ]);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("keeps a deleted project's Codespace reserved for its original folder", () => {
    const projectId = ProjectId.make("unrelated-project");
    const test = harness({
      deletedProjects: [{ projectId: testProjectId, workspaceRoot: "/workspace/other" }],
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      expect((yield* service.project({ projectId })).reclaimableNames ?? []).toEqual([]);
      expect((yield* service.bind({ projectId, name: managed.name }).pipe(Effect.flip)).code).toBe(
        "conflict",
      );
    }).pipe(Effect.provide(test.layer));
  });
  it.effect(
    "prepares a checkout without closing host terminals or changing existing threads",
    () => {
      const projectId = ProjectId.make("project-test");
      const test = harness({
        threads: [
          { id: ThreadId.make("owned"), projectId, status: "idle", pendingRuntimeRequest: null },
          {
            id: ThreadId.make("other"),
            projectId: ProjectId.make("other"),
            status: "idle",
            pendingRuntimeRequest: null,
          },
        ],
      });
      return Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.run({
          action: "connect",
          name: managed.name,
          clientRequestId: "computer-connect-test",
        });
        yield* completed(service, "computer-connect-test");
        yield* service.bind({ projectId, name: managed.name });
        expect((yield* service.snapshot).bindingRevision).toBe(1);
        yield* service.bind({ projectId, name: null });
        const changed = yield* service.changes.pipe(Stream.runHead);
        expect(Option.getOrThrow(changed).bindingRevision).toBe(1);
        expect(test.targetEvents).toEqual(["bind:test-space-1"]);
        const requests = test.requests.length;
        const prepares = test.prepares();
        const inspections = test.remoteInspections();
        for (let index = 0; index < 2; index++) {
          const selected = yield* service.bind({ projectId, name: managed.name });
          expect(selected.workspacePath).toBe("/workspaces/fork");
          yield* service.bind({ projectId, name: null });
        }
        expect(test.requests).toHaveLength(requests);
        expect(test.prepares()).toBe(prepares);
        expect(test.remoteInspections()).toBe(inspections);
        expect((yield* service.snapshot).bindingRevision).toBe(1);
        yield* service.run({
          action: "connect",
          name: managed.name,
          projectId,
          clientRequestId: "explicit-reconnect",
        });
        expect((yield* completed(service, "explicit-reconnect")).status).toBe("succeeded");
        expect(test.prepares()).toBe(prepares + 1);
      }).pipe(Effect.provide(test.layer));
    },
  );
  it.effect("retries saving a prepared checkout after binding persistence fails", () => {
    let fail = true;
    const test = harness({
      bindings: [],
      beforeBind: () =>
        fail
          ? Effect.fail(
              new CodespacesError({ code: "configuration", message: "Storage unavailable" }),
            )
          : Effect.void,
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.run({
        action: "connect",
        name: managed.name,
        clientRequestId: "retry-binding",
      });
      yield* completed(service, "retry-binding");
      expect(
        (yield* service.bind({ projectId: testProjectId, name: managed.name }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      fail = false;
      yield* service.bind({ projectId: testProjectId, name: managed.name });
      expect(test.targetEvents).toEqual(["bind:" + managed.name]);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("host selection leaves a waiting Codespace thread untouched", () => {
    const projectId = ProjectId.make("project-test");
    const test = harness({
      threads: [
        { id: ThreadId.make("waiting"), projectId, status: "waiting", pendingRuntimeRequest: null },
      ],
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      expect((yield* service.bind({ projectId, name: null }).pipe(Effect.result))._tag).toBe(
        "Success",
      );
      expect(test.targetEvents).toEqual([]);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("disconnects forwards belonging to the previous GitHub account", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.run({
        action: "connect",
        projectId: ProjectId.make("project-test"),
        name: managed.name,
        clientRequestId: "connect-account",
      });
      yield* completed(service, "connect-account");
      test.account("different");
      expect(
        (yield* service.bind({ projectId: testProjectId, name: managed.name }).pipe(Effect.result))
          ._tag,
      ).toBe("Failure");
      expect(test.disconnects()).toBe(1);
      expect((yield* service.snapshot).environments[0]?.connected).toBe(false);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("deletes compute and removes the controller record after inspecting work", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.configure(configuration);
      yield* service.run({
        action: "connect",
        projectId: ProjectId.make("project-test"),
        name: "test-space-1",
        clientRequestId: "connect-delete-test",
      });
      yield* completed(service, "connect-delete-test");
      yield* service.run({
        action: "delete",
        name: "test-space-1",
        clientRequestId: "delete-request-1",
      });
      expect((yield* completed(service, "delete-request-1")).status).toBe("succeeded");
      expect(test.requests.find((request) => request.method === "DELETE")?.path).toBe(
        "user/codespaces/test-space-1",
      );
      expect((yield* service.snapshot).environments).toEqual([]);
      expect(test.disconnects()).toBe(1);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("restores available forwards after restart only for the current GitHub account", () => {
    const test = harness({
      saved: new TextEncoder().encode(
        json({
          configuration,
          operations: [],
          requests: {},
          environments: [
            managed,
            { ...managed, name: "other-account-space", account: "other", codespaceId: 2 },
          ],
        }),
      ),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      const restored = yield* service.changes.pipe(
        Stream.filter((snapshot) =>
          snapshot.operations.some((operation) => operation.status === "succeeded"),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(
        restored.environments.find((entry) => entry.name === managed.name)?.environmentId,
      ).toBe(managed.environmentId);
      expect(restored.environments.find((entry) => entry.account === "other")?.connected).toBe(
        false,
      );
      expect(test.connects()).toBe(1);
      expect(test.requests.some((request) => request.method === "POST")).toBe(false);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("requires stopped compute for resizing and sends rename updates through GitHub", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.run({
        action: "update",
        name: "test-space-1",
        machine: "basicLinux32gb",
        clientRequestId: "resize-request-1",
      });
      expect((yield* completed(service, "resize-request-1")).status).toBe("failed");
      expect(test.requests.some((request) => request.method === "PATCH")).toBe(false);
      yield* service.run({
        action: "update",
        name: "test-space-1",
        displayName: "Renamed",
        clientRequestId: "rename-request-1",
      });
      expect((yield* completed(service, "rename-request-1")).status).toBe("succeeded");
      expect(test.requests.find((request) => request.method === "PATCH")?.body).toEqual({
        display_name: "Renamed",
      });
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("creates the blank template instead of the project's devcontainer", () => {
    const test = harness({ hasDevcontainer: false });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      expect(
        (yield* service.project({ projectId: testProjectId, name: managed.name })).eligible,
      ).toBe(true);
      yield* service.run(create);
      expect((yield* completed(service, create.clientRequestId)).status).toBe("succeeded");
      const body = test.requests.find(
        (request) => request.path === "user/codespaces" && request.method === "POST",
      )?.body;
      expect(body).toMatchObject({ repository_id: 42 });
      expect(body).not.toHaveProperty("devcontainer_path");
      expect(body).not.toHaveProperty("ref");
    }).pipe(Effect.provide(test.layer));
  });
  it.effect(
    "persists acceptance and reuses identical create requests without creating twice",
    () => {
      const test = harness();
      return Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.configure(configuration);
        const first = yield* service.run(create);
        expect(first.status).toBe("running");
        expect((yield* completed(service, create.clientRequestId)).status).toBe("succeeded");
        expect((yield* service.run(create)).status).toBe("succeeded");
        expect(
          test.requests.filter(
            (request) => request.path === "user/codespaces" && request.method === "POST",
          ),
        ).toHaveLength(1);
        expect(test.connects()).toBe(1);
        expect(test.saved().byteLength).toBeGreaterThan(0);
      }).pipe(Effect.provide(test.layer));
    },
  );
  it.effect("rejects request ID reuse with different inputs or accounts", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.configure(configuration);
      yield* service.run(create);
      yield* completed(service, create.clientRequestId);
      expect((yield* service.run({ ...create, retentionDays: 2 }).pipe(Effect.flip)).code).toBe(
        "conflict",
      );
      test.account("different");
      expect((yield* service.run(create).pipe(Effect.flip)).code).toBe("conflict");
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("serializes conflicting operations while work is running", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const test = harness({
        connect: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(managed),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.configure(configuration);
        yield* service.run({
          action: "connect",
          projectId: ProjectId.make("project-test"),
          name: managed.name,
          clientRequestId: "connect-request-1",
        });
        yield* Deferred.await(entered);
        expect(
          (yield* service
            .run({ action: "stop", name: managed.name, clientRequestId: "stop-request-1" })
            .pipe(Effect.flip)).code,
        ).toBe("busy");
        yield* Deferred.succeed(release, undefined);
        yield* completed(service, "connect-request-1");
      }).pipe(Effect.provide(test.layer));
    }),
  );
  it.effect("pins API and host credentials for the duration of an accepted operation", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const hostTokens: string[] = [];
      const test = harness({
        connect: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
            const credential = yield* GitHubRequestPolicy.PinnedGitHubCredential;
            hostTokens.push(Redacted.value(credential!.token));
            return managed;
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.configure(configuration);
        yield* service.run(create);
        yield* Deferred.await(entered);
        test.account("different");
        yield* Deferred.succeed(release, undefined);
        yield* completed(service, create.clientRequestId);
        expect(hostTokens).toEqual(["first-token"]);
        expect(new Set(test.pinnedTokens)).toEqual(new Set(["first-token"]));
      }).pipe(Effect.provide(test.layer));
    }),
  );
  it.effect("refuses active work without issuing stop and allows explicit force", () => {
    const test = harness({
      prepareStop: (_environment, _configuration, force) =>
        force
          ? Effect.void
          : Effect.fail(new CodespacesError({ code: "conflict", message: "Active work" })),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.configure(configuration);
      yield* service.run({
        action: "connect",
        projectId: ProjectId.make("project-test"),
        name: managed.name,
        clientRequestId: "connect-request-1",
      });
      yield* completed(service, "connect-request-1");
      yield* service.run({ action: "stop", name: managed.name, clientRequestId: "stop-request-1" });
      expect((yield* completed(service, "stop-request-1")).status).toBe("failed");
      expect(test.requests.some((request) => request.path.endsWith("/stop"))).toBe(false);
      yield* service.run({
        action: "stop",
        name: managed.name,
        clientRequestId: "stop-request-2",
        force: true,
      });
      expect((yield* completed(service, "stop-request-2")).status).toBe("succeeded");
      expect((yield* service.snapshot).environments[0]?.connected).toBe(false);
      expect(test.disconnects()).toBe(1);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("waits for slow GitHub shutdown before reporting stopped compute", () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      let stopping = false;
      let checks = 0;
      const test = harness({
        rest: (input) =>
          Effect.gen(function* () {
            if (input.path.endsWith("/stop")) stopping = true;
            if (stopping && input.path === "user/codespaces/test-space-1") {
              checks++;
              yield* Deferred.succeed(waiting, undefined);
            }
            return {
              status: 200,
              headers: {},
              body: json(
                input.path === "user"
                  ? { login: "example" }
                  : raw(1, stopping ? (checks >= 65 ? "Shutdown" : "ShuttingDown") : "Available"),
              ),
              truncated: false,
              invalidUtf8: false,
            };
          }),
      });
      yield* Effect.gen(function* () {
        const service = yield* Codespaces.Codespaces;
        yield* service.configure(configuration);
        yield* service.run({
          action: "connect",
          projectId: ProjectId.make("project-test"),
          name: managed.name,
          clientRequestId: "connect-slow-stop",
        });
        yield* completed(service, "connect-slow-stop");
        yield* service.run({
          action: "stop",
          name: managed.name,
          clientRequestId: "slow-stop",
        });
        yield* Deferred.await(waiting);
        expect((yield* service.snapshot).operations.at(-1)?.status).toBe("running");
        yield* TestClock.adjust("3 minutes");
        expect((yield* completed(service, "slow-stop")).status).toBe("succeeded");
        expect(test.requests.filter((request) => request.path.endsWith("/stop"))).toHaveLength(1);
        expect((yield* service.snapshot).environments[0]?.connected).toBe(false);
      }).pipe(Effect.provide(test.layer));
    }),
  );
  it.effect("does not wake a stopped Codespace on reconnect", () => {
    const test = harness({
      rest: (input) =>
        Effect.succeed({
          status: 200,
          headers: {},
          body: json(input.path === "user" ? { login: "example" } : raw(1, "Shutdown")),
          truncated: false,
          invalidUtf8: false,
        }),
    });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.configure(configuration);
      yield* service.run({
        action: "connect",
        projectId: ProjectId.make("project-test"),
        name: managed.name,
        clientRequestId: "connect-request-1",
      });
      expect((yield* completed(service, "connect-request-1")).status).toBe("failed");
      expect(test.requests.some((request) => request.method === "POST")).toBe(false);
      expect(test.connects()).toBe(0);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("uses the host rebuild adapter rather than a nonexistent REST endpoint", () => {
    const test = harness();
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      yield* service.configure(configuration);
      yield* service.run({
        action: "rebuild",
        projectId: ProjectId.make("project-test"),
        name: managed.name,
        clientRequestId: "rebuild-request-1",
        force: true,
      });
      expect((yield* completed(service, "rebuild-request-1")).status).toBe("succeeded");
      expect(test.rebuilds()).toBe(1);
      expect(test.requests.some((request) => request.path.endsWith("/rebuild"))).toBe(false);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("lists every GitHub page", () => {
    const test = harness({
      rest: (input) =>
        Effect.succeed({
          status: 200,
          headers: {},
          body: json(
            input.path === "user"
              ? { login: "example" }
              : {
                  codespaces: input.path.endsWith("page=1")
                    ? Array.from({ length: 100 }, (_, index) => raw(index + 1))
                    : [raw(101)],
                },
          ),
          truncated: false,
          invalidUtf8: false,
        }),
    });
    return Effect.gen(function* () {
      expect((yield* (yield* Codespaces.Codespaces).list).codespaces).toHaveLength(101);
      expect(
        test.requests.filter((request) => request.path.startsWith("user/codespaces?")),
      ).toHaveLength(2);
    }).pipe(Effect.provide(test.layer));
  });
  it.effect("records interruption after restart without replaying create", () => {
    const saved = new TextEncoder().encode(
      json({
        configuration,
        environments: [],
        requests: {
          "create-request-1": requestKey({ account: "example", input: create }),
        },
        operations: [
          {
            clientRequestId: "create-request-1",
            action: "create",
            name: null,
            status: "running",
            stage: "creating",
            message: "Creating",
            createdAt: "2026-10-08T00:00:00Z",
          },
        ],
      }),
    );
    const test = harness({ saved });
    return Effect.gen(function* () {
      const service = yield* Codespaces.Codespaces;
      expect((yield* service.run(create)).status).toBe("failed");
      expect(test.requests.some((request) => request.method === "POST")).toBe(false);
      expect((yield* service.snapshot).operations[0]?.message).toContain("will not be replayed");
    }).pipe(Effect.provide(test.layer));
  });
});

it.effect("ignores scripts beside devcontainer configurations", () => {
  const test = harness({
    devcontainerEntries: ["on-create.sh", "update-content.sh", "fork-update"],
  });
  return Effect.gen(function* () {
    const service = yield* Codespaces.Codespaces;
    const info = yield* service.project({ projectId: ProjectId.make("project-test") });
    expect(info.eligible).toBe(true);
    expect(info.devcontainerPaths).toEqual([
      ".devcontainer/devcontainer.json",
      ".devcontainer/fork-update/devcontainer.json",
    ]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("creates a blank computer without a project", () => {
  const test = harness();
  return Effect.gen(function* () {
    const service = yield* Codespaces.Codespaces;
    const operation = yield* service.run({
      action: "create",
      clientRequestId: "blank-create-request",
      machine: "basicLinux32gb",
      idleTimeoutMinutes: 30,
      retentionDays: 1,
    });
    expect((yield* completed(service, operation.clientRequestId)).status).toBe("succeeded");
    expect(test.requests.some((request) => request.path === "repos/github/codespaces-blank")).toBe(
      true,
    );
    expect(
      test.requests.find(
        (request) => request.path === "user/codespaces" && request.method === "POST",
      )?.body,
    ).toMatchObject({ repository_id: 42 });
    expect(test.targetEvents).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});

it.effect("adds a project without a GitHub remote or devcontainer to an unrelated computer", () => {
  const test = harness({ bindings: [], hasDevcontainer: false, origin: "" });
  return Effect.gen(function* () {
    const service = yield* Codespaces.Codespaces;
    const info = yield* service.project({ projectId: testProjectId, name: managed.name });
    expect(info.eligible).toBe(true);
    expect(info.repository).toBe("");
    expect(info.devcontainerPaths).toEqual([]);
    yield* service.run({
      action: "connect",
      projectId: testProjectId,
      name: managed.name,
      clientRequestId: "unrelated-computer",
    });
    expect((yield* completed(service, "unrelated-computer")).status).toBe("succeeded");
    expect(
      (yield* service.project({ projectId: testProjectId, name: managed.name })).workspacePath,
    ).toBe("/workspaces/fork");
  }).pipe(Effect.provide(test.layer));
});

it.effect("persists setup notification dismissal and lets the user restore it", () => {
  const binding = {
    projectId: testProjectId,
    localRoot: "/workspace/fork",
    name: managed.name,
    remoteRoot: "/workspaces/fork",
    setupWarning: "Setup exceeded its memory limit.",
  };
  const test = harness({ bindings: [binding] });
  return Effect.gen(function* () {
    const service = yield* Codespaces.Codespaces;
    const dismissed = yield* service.bind({
      projectId: testProjectId,
      name: managed.name,
      dismissSetupWarning: true,
    });
    expect(dismissed.setupWarningDismissed).toBe(true);
    expect(dismissed.setupWarning).toBe(binding.setupWarning);
    const restored = yield* service.bind({
      projectId: testProjectId,
      name: managed.name,
      dismissSetupWarning: false,
    });
    expect(restored.setupWarningDismissed).toBe(false);
    expect(test.requests.filter((request) => request.method === "POST")).toEqual([]);
  }).pipe(Effect.provide(test.layer));
});
