import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProjectId,
  ProjectFileSyncPeerInput,
  OrchestratorMcpFailure,
  type Project,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import * as Projects from "./ProjectService.ts";
import * as Identities from "./RepositoryIdentityResolver.ts";
import * as Files from "./ProjectFileSyncFiles.ts";
import * as Sync from "./ProjectFileSync.ts";

const decodePeerInput = Schema.decodeUnknownEffect(
  Schema.Struct({ request: ProjectFileSyncPeerInput }),
);

it.effect(
  "syncs both ways, preserves concurrent edits, survives restart, and stops when disabled",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const local = path.join(root, "mac");
      const remote = path.join(root, "windows");
      yield* fs.makeDirectory(local);
      yield* fs.makeDirectory(remote);
      const projectId = ProjectId.make("local");
      const environmentId = EnvironmentId.make("windows");
      const identity = {
        canonicalKey: "github.com/acme/app",
        rootPath: local,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      const project: Project = {
        id: projectId,
        title: "app",
        workspaceRoot: local,
        repositoryIdentity: identity,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        deletedAt: null,
      };
      const remoteProject = { ...project, id: ProjectId.make("remote"), workspaceRoot: remote };
      const filesLayer = Files.layer.pipe(
        Layer.provide(
          Layer.mock(VcsDriver.VcsDriver)({
            checkpoints: {
              captureCheckpoint: () => Effect.die("unused"),
              hasCheckpointRef: () => Effect.die("unused"),
              restoreCheckpoint: () => Effect.die("unused"),
              diffCheckpoints: () => Effect.die("unused"),
              listAuthoredPaths: () => Effect.die("unused"),
              deleteCheckpointRefs: () => Effect.die("unused"),
            },
            filterIgnoredPaths: (_cwd, paths) =>
              Effect.succeed(paths.filter((name) => name !== "ignored.txt")),
            listWorkspaceFiles: (cwd) =>
              fs.readDirectory(cwd).pipe(
                Effect.map((names) => ({
                  paths: names.filter((name) => name !== "ignored.txt"),
                  truncated: false,
                  freshness: {
                    source: "live-local" as const,
                    observedAt: DateTime.makeUnsafe(0),
                    expiresAt: Option.none(),
                  },
                })),
                Effect.orDie,
              ),
          }),
        ),
      );
      const files = Context.get(yield* Layer.build(filesLayer), Files.ProjectFileSyncFiles);
      const settings = yield* Settings.ServerSettingsService.pipe(
        Effect.provide(
          Settings.ServerSettingsService.layerTest({
            linkedEnvironmentsEnabled: true,
            projectSettingsOverrides: { [projectId]: { fileSyncEnvironmentId: environmentId } },
          }),
        ),
      );
      let offline = false;
      const dependencies = Layer.mergeAll(
        Layer.succeed(Files.ProjectFileSyncFiles, files),
        Layer.succeed(Settings.ServerSettingsService, settings),
        ServerConfig.layerTest(root, path.join(root, "state")),
        Layer.mock(Projects.ProjectService)({ getById: () => Effect.succeedSome(project) }),
        Layer.mock(Identities.RepositoryIdentityResolver)({
          resolve: () => Effect.succeed(identity),
        }),
        Layer.mock(PeerLinks.PeerLinks)({ get: () => Effect.succeedNone }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: (input) =>
            Effect.gen(function* () {
              if (offline)
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Offline",
                });
              if (input.tool === "t3_project_list")
                // oxlint-disable-next-line t3code/no-inline-schema-compile -- The mocked peer decodes the schema supplied by each generic call.
                return yield* Schema.decodeEffect(input.success)({
                  projects: [remoteProject],
                  nextCursor: null,
                }).pipe(Effect.orDie);
              const { request } = yield* decodePeerInput(input.arguments).pipe(Effect.orDie);
              const response =
                request.op === "changes"
                  ? { op: "changes", changes: yield* files.changes(remote, request.cursor) }
                  : request.op === "read"
                    ? {
                        op: "read",
                        files: yield* Effect.forEach(request.paths, (name) =>
                          files.read(remote, name),
                        ),
                      }
                    : {
                        op: "write",
                        results: yield* Effect.forEach(request.files, (file) =>
                          files.write(remote, file),
                        ),
                      };
              // oxlint-disable-next-line t3code/no-inline-schema-compile -- The mocked peer decodes the schema supplied by each generic call.
              return yield* Schema.decodeEffect(input.success)(response).pipe(Effect.orDie);
            }).pipe(
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Peer failed",
                  }),
              ),
            ),
        }),
      );
      const makeSync = Effect.map(
        Layer.build(Sync.layer.pipe(Layer.provide(dependencies))),
        (context) => Context.get(context, Sync.ProjectFileSync),
      );
      let sync = yield* makeSync;
      const refresh = Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        yield* sync.refresh();
        const status = yield* Stream.runHead(sync.stream);
        return Option.getOrThrow(status).statuses[0];
      });
      yield* fs.writeFileString(path.join(local, "one.txt"), "first");
      expect((yield* refresh)?.state).toBe("synced");
      expect(yield* fs.readFileString(path.join(remote, "one.txt"))).toBe("first");
      yield* fs.writeFileString(path.join(remote, "two.txt"), "from Windows");
      yield* refresh;
      expect(yield* fs.readFileString(path.join(local, "two.txt"))).toBe("from Windows");
      yield* fs.writeFileString(path.join(local, "one.txt"), "Mac edit");
      yield* fs.writeFileString(path.join(remote, "one.txt"), "Windows edit");
      const conflict = yield* refresh;
      expect(conflict?.conflicts).toHaveLength(1);
      const copy = conflict!.conflicts[0]!.copyPath;
      expect(yield* fs.readFileString(path.join(local, copy))).toBe("Windows edit");
      expect(yield* fs.readFileString(path.join(remote, copy))).toBe("Windows edit");
      expect(yield* fs.readFileString(path.join(remote, "one.txt"))).toBe("Mac edit");
      sync = yield* makeSync;
      yield* fs.remove(path.join(remote, "two.txt"));
      yield* refresh;
      expect(yield* fs.exists(path.join(local, "two.txt"))).toBe(false);
      offline = true;
      yield* fs.writeFileString(path.join(local, "offline.txt"), "pending");
      expect((yield* refresh)?.state).toBe("error");
      offline = false;
      expect((yield* refresh)?.state).toBe("synced");
      expect(yield* fs.readFileString(path.join(remote, "offline.txt"))).toBe("pending");
      yield* fs.writeFileString(path.join(remote, "ignored.txt"), "private");
      yield* fs.writeFileString(path.join(local, "ignored.txt"), "also private");
      yield* refresh;
      expect(yield* fs.readFileString(path.join(remote, "ignored.txt"))).toBe("private");
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { fileSyncEnvironmentId: null } },
      });
      yield* fs.writeFileString(path.join(local, "stopped.txt"), "stop");
      expect(yield* refresh).toBeUndefined();
      expect(yield* fs.exists(path.join(remote, "stopped.txt"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
