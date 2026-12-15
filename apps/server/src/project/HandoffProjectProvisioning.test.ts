import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  CommandId,
  GitCommandError,
  OrchestrationDispatchCommandError,
  ProjectId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as HandoffProjectProvisioning from "./HandoffProjectProvisioning.ts";
import { git, makeForge } from "./HandoffProjectProvisioning.testkit.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerTest = Layer.mergeAll(
  ProjectCloneTracker.layer.pipe(
    Layer.provideMerge(SourceControlRepositoryService.layer),
    // No forge here: moves clone by address alone.
    Layer.provide(
      Layer.effect(
        SourceControlProviderRegistry.SourceControlProviderRegistry,
        SourceControlProviderRegistry.makeWithProviders([]),
      ).pipe(
        Layer.provide(ServerSourceControlHost.layer),
        Layer.provideMerge(VcsDriverRegistry.layer),
      ),
    ),
  ),
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provide(
      Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
        invalidate: () => Effect.void,
        resolvePath: () => Effect.succeed(null),
      }),
    ),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
).pipe(
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "handoff-provisioning-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A forge, and this environment set to put new projects below its `box-projects`. */
const setUp = Effect.gen(function* () {
  const forge = yield* makeForge;
  yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
    addProjectBaseDirectory: forge.baseDirectory,
  });
  const input = {
    mode: "ensure" as const,
    remoteUrl: forge.remoteUrl,
    canonicalKey: sourceControlDefinitions.repositoryKeyFromRemote(forge.remoteUrl)!,
    title: "handoff-app",
  };
  const provisioning = yield* HandoffProjectProvisioning.make;
  const ensure = (
    move: Parameters<typeof provisioning.ensure>[0],
    wait: Duration.Input = Duration.seconds(30),
  ) => provisioning.ensure(move, { wait, start: true });
  return { forge, input, provisioning, ensure };
});

const projectsHere = ProjectService.ProjectService.pipe(
  Effect.flatMap((projects) => projects.listPage({ cursor: 0, limit: 100 })),
  Effect.map((page) => page.projects),
);

it.live("previews without touching the disk, and refuses an address it may not clone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { forge, input, provisioning } = yield* setUp;
      expect(yield* provisioning.preview(input)).toEqual({
        status: "ready",
        action: "clone",
        projectId: null,
        repository: forge.remoteUrl,
        workspaceRoot: forge.destination,
        repositoryRoot: forge.destination,
      });
      const unsafe = yield* Effect.flip(
        provisioning.preview({
          ...input,
          remoteUrl: "ext::sh -c touch% /tmp/pwned",
        }),
      );
      expect(unsafe.message).toContain("cannot be cloned automatically");
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("moves asking at once share one clone, answering `cloning` until it lands", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { forge, input, ensure } = yield* setUp;
      yield* fileSystem.writeFileString(forge.hold, "");
      const first = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(200));
      expect(first).toMatchObject({ status: "cloning", action: "clone" });
      const second = yield* ensure({ ...input, handoffId: "two" }).pipe(Effect.forkChild);
      yield* fileSystem.remove(forge.hold);
      const joined = yield* Fiber.join(second);
      expect(joined).toMatchObject({ status: "ready", projectId: first.projectId });
      expect(yield* ensure({ ...input, handoffId: "one" })).toEqual(joined);
      expect((yield* projectsHere).map((project) => project.id)).toEqual([first.projectId]);
      expect((yield* git(forge.destination, ["remote", "get-url", "origin"])).trim()).toBe(
        forge.remoteUrl,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("leaves a folder that holds something else, and a changed plan, to the user", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, ensure } = yield* setUp;
      yield* fileSystem.makeDirectory(forge.destination, { recursive: true });
      yield* fileSystem.writeFileString(path.join(forge.destination, "notes.txt"), "mine\n");
      const occupied = yield* Effect.flip(ensure({ ...input, handoffId: "one" }));
      expect(occupied.message).toContain("is not a clone of this repository");
      expect(yield* fileSystem.readDirectory(forge.destination)).toEqual(["notes.txt"]);

      yield* fileSystem.remove(forge.destination, { recursive: true });
      yield* git(forge.root, ["clone", "--quiet", forge.origin, forge.destination]);
      yield* git(forge.destination, ["remote", "set-url", "origin", forge.remoteUrl]);
      const drifted = yield* Effect.flip(
        ensure({ ...input, handoffId: "one", expectedAction: "clone" }),
      );
      expect(drifted.message).toContain("Review the move again");
      expect(yield* projectsHere).toEqual([]);
      const adopted = yield* ensure({ ...input, handoffId: "one", expectedAction: "adopt" });
      expect(adopted).toMatchObject({ status: "ready", action: "adopt" });
      expect((yield* projectsHere).map((project) => project.id)).toEqual([adopted.projectId]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("removes a clone that lacks the move's folder, and everything it made for it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { forge, input, ensure } = yield* setUp;
      const missing = yield* ensure({ ...input, handoffId: "one", subdirectory: "packages/gone" });
      expect(missing).toMatchObject({ status: "failed", projectId: expect.any(String) });
      expect(missing.detail).toContain("has no folder packages/gone");
      expect(yield* projectsHere).toEqual([]);
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      expect(yield* clones.join({ ...joinOf(forge), claimant: "handoff:one" })).toBeNull();
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("stops and removes a clone once the last move that wanted it lets go", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { forge, input, provisioning, ensure } = yield* setUp;
      yield* fileSystem.writeFileString(forge.hold, "");
      const first = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
      yield* ensure({ ...input, handoffId: "two" }, Duration.millis(100));
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* provisioning.cancel("one");
      expect(yield* clones.get(first.projectId!)).toMatchObject({ phase: "running" });
      yield* provisioning.cancel("two");
      expect(yield* clones.get(first.projectId!)).toBeNull();
      expect(yield* projectsHere).toEqual([]);
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a move joins a clone already going here only as its user accepted it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, provisioning, ensure } = yield* setUp;
      yield* fileSystem.writeFileString(forge.hold, "");
      const first = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
      expect(first).toMatchObject({ status: "cloning" });
      const adopting = yield* Effect.flip(
        ensure({ ...input, handoffId: "two", expectedAction: "adopt" }, Duration.millis(100)),
      );
      expect(adopting.message).toContain("Review the move again");
      const elsewhere = yield* Effect.flip(
        ensure(
          {
            ...input,
            handoffId: "two",
            expectedAction: "clone",
            expectedWorkspaceRoot: path.join(forge.root, "accepted-elsewhere"),
          },
          Duration.millis(100),
        ),
      );
      expect(elsewhere.message).toContain("Review the move again");
      // Neither claimed the clone: the first move letting go stops it.
      yield* provisioning.cancel("one");
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      expect(yield* clones.get(first.projectId!)).toBeNull();
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("cancelling a move stops its clone after new projects here go elsewhere", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, provisioning, ensure } = yield* setUp;
      yield* fileSystem.writeFileString(forge.hold, "");
      const first = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        addProjectBaseDirectory: path.join(forge.root, "elsewhere"),
      });
      const released = yield* provisioning.cancel("one");
      expect(released).toMatchObject({ status: "released", projectId: first.projectId });
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      expect(yield* clones.get(first.projectId!)).toBeNull();
      expect(yield* projectsHere).toEqual([]);
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a move asked again after a restart removes the staging folder git was cut short in", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, ensure } = yield* setUp;
      yield* fileSystem.writeFileString(forge.hold, "");
      const first = yield* ensure(
        { ...input, handoffId: "one", expectedAction: "clone" },
        Duration.millis(100),
      );
      expect(first).toMatchObject({ status: "cloning" });
      // Git writes beside the folder, in a staging folder the move's record names.
      const { stagingPath } = yield* readRecord(first.projectId!);
      expect(path.dirname(stagingPath!)).toBe(forge.baseDirectory);
      expect(path.basename(stagingPath!)).toMatch(/^\.t3-clone-/);
      expect(yield* fileSystem.readDirectory(forge.destination)).toEqual([]);
      // The restart: the server exits with git mid-clone, leaving its staging folder and the
      // move's empty folder, project and record.
      yield* (yield* ProjectCloneTracker.ProjectCloneTracker).discard(first.projectId!);
      const partial = path.join(stagingPath!, "handoff-app");
      yield* fileSystem.makeDirectory(partial, { recursive: true });
      yield* git(partial, ["init", "--quiet"]);
      yield* fileSystem.remove(forge.hold);
      const restarted = yield* ProjectCloneTracker.make;
      const provisioning = yield* HandoffProjectProvisioning.make;
      // The project stands for no checkout, so no move picks it from the list.
      expect(yield* HandoffProjectProvisioning.unfinishedProjectIds(yield* projectsHere)).toEqual(
        new Set([first.projectId]),
      );
      const preview = yield* provisioning
        .preview(input)
        .pipe(Effect.provideService(ProjectCloneTracker.ProjectCloneTracker, restarted));
      expect(preview).toMatchObject({
        action: "clone",
        projectId: null,
        workspaceRoot: forge.destination,
      });
      const again = yield* provisioning
        .ensure(
          {
            ...input,
            handoffId: "two",
            expectedAction: "clone",
            expectedWorkspaceRoot: preview.workspaceRoot,
          },
          { wait: Duration.seconds(30), start: true },
        )
        .pipe(Effect.provideService(ProjectCloneTracker.ProjectCloneTracker, restarted));
      expect(again).toMatchObject({ status: "ready", action: "clone" });
      expect((yield* projectsHere).map((project) => project.id)).toEqual([again.projectId]);
      expect(yield* fileSystem.exists(path.join(forge.destination, "app.ts"))).toBe(true);
      expect(yield* fileSystem.readDirectory(forge.baseDirectory)).toEqual(["handoff-app"]);
      expect(yield* unfinishedRecords).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a clone that cannot register leaves a checkout that appeared there meanwhile", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge } = yield* setUp;
      const projects = yield* ProjectService.ProjectService;
      const checkout = path.join(forge.destination, ".git", "HEAD");
      const error = yield* Effect.flip(
        (yield* ProjectCloneTracker.ProjectCloneTracker).start(
          {
            projectId: ProjectId.make("project-unregistered"),
            title: "handoff-app",
            createdAt: "2026-12-01T00:00:00.000Z",
            remoteUrl: forge.remoteUrl,
            destinationPath: forge.destination,
          },
          {
            ...ProjectCloneTracker.projectCloneHooks(projects),
            createProject: () =>
              fileSystem
                .makeDirectory(path.dirname(checkout), { recursive: true })
                .pipe(
                  Effect.andThen(fileSystem.writeFileString(checkout, "ref: refs/heads/main\n")),
                  Effect.orDie,
                  Effect.andThen(
                    Effect.fail(
                      new OrchestrationDispatchCommandError({ message: "Not registered." }),
                    ),
                  ),
                ),
          },
        ),
      );
      expect(error.message).toBe("Not registered.");
      expect(yield* fileSystem.readFileString(checkout)).toBe("ref: refs/heads/main\n");
    }),
  ).pipe(Effect.provide(layerTest)),
);

const joinOf = (forge: { readonly destination: string; readonly remoteUrl: string }) => ({
  destinationPath: forge.destination,
  cloneUrl: forge.remoteUrl,
  subdirectory: null,
  restrictProtocols: true,
});

/** The records of clones moves started here, by file name. */
const unfinishedRecords = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return yield* fileSystem.readDirectory(path.join(stateDir, "handoff-clones")).pipe(
    Effect.map((names) => names.filter((name) => name.endsWith(".json"))),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
});

/** The record a move keeps of its clone until that lands or goes. */
const readRecord = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const text = yield* fileSystem.readFileString(
      path.join(stateDir, "handoff-clones", `${projectId}.json`),
    );
    return JSON.parse(text) as { readonly stagingPath?: string; readonly workspaceRoot: string };
  }).pipe(Effect.orDie);

/** Clones the tracker started, by project, as they come and go. */
const countClones = Effect.gen(function* () {
  const seen = new Set<ProjectId>();
  yield* (yield* ProjectCloneTracker.ProjectCloneTracker).stream.pipe(
    Stream.runForEach((clones) =>
      Effect.sync(() => {
        for (const clone of clones) seen.add(clone.projectId);
      }),
    ),
    Effect.forkScoped,
  );
  return seen;
});

it.live("a move that failed answers the same when asked again, and clones nothing more", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, ensure } = yield* setUp;
      const started = yield* countClones;
      yield* fileSystem.writeFileString(forge.hold, "");
      const one = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
      const two = yield* ensure({ ...input, handoffId: "two" }, Duration.millis(100));
      expect(two).toMatchObject({ status: "cloning", projectId: one.projectId });
      // The repository goes from the forge while git waits on it: the shared clone fails.
      const gone = path.join(forge.root, "gone.git");
      yield* fileSystem.rename(forge.origin, gone);
      yield* fileSystem.remove(forge.hold);
      const failed = yield* ensure({ ...input, handoffId: "one" });
      expect(failed).toMatchObject({ status: "failed" });
      // The forge is back, but neither move clones again: one's answer was lost, two polls.
      yield* fileSystem.rename(gone, forge.origin);
      expect(yield* ensure({ ...input, handoffId: "one" })).toMatchObject({
        status: "failed",
        detail: failed.detail,
      });
      expect(yield* ensure({ ...input, handoffId: "two" })).toMatchObject({
        status: "failed",
        detail: failed.detail,
      });
      expect(started.size).toBe(1);
      expect(yield* projectsHere).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a move cancelled before it asked here starts no clone when it asks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { forge, input, provisioning, ensure } = yield* setUp;
      const started = yield* countClones;
      yield* provisioning.cancel("one");
      expect(yield* ensure({ ...input, handoffId: "one", expectedAction: "clone" })).toMatchObject({
        status: "failed",
        detail: "The move was cancelled.",
      });
      expect(started.size).toBe(0);
      expect(yield* projectsHere).toEqual([]);
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a move asking while another registers its clone leaves that clone's record", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { forge, input, provisioning } = yield* setUp;
      // The first move pauses once its record is written, before its clone is tracked. A
      // record is written whole, then renamed into place.
      const recorded = yield* Deferred.make<void>();
      const proceed = yield* Deferred.make<void>();
      const pausing = {
        ...fileSystem,
        rename: (from: string, to: string) =>
          fileSystem
            .rename(from, to)
            .pipe(
              Effect.andThen(
                to.includes("handoff-clones")
                  ? Deferred.succeed(recorded, undefined).pipe(
                      Effect.andThen(Deferred.await(proceed)),
                    )
                  : Effect.void,
              ),
            ),
      } satisfies FileSystem.FileSystem;
      const move = (handoffId: string) =>
        provisioning.ensure({ ...input, handoffId }, { wait: Duration.millis(100), start: true });
      yield* fileSystem.writeFileString(forge.hold, "");
      const one = yield* move("one").pipe(
        Effect.provideService(FileSystem.FileSystem, pausing),
        Effect.forkChild,
      );
      yield* Deferred.await(recorded);
      const [record] = yield* unfinishedRecords;
      const two = yield* move("two").pipe(Effect.forkChild);
      // No event marks what must not happen: give the second move time to clear records.
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- proves an absence, see above
      yield* Effect.sleep(Duration.millis(500));
      expect(yield* unfinishedRecords).toEqual([record]);
      yield* Deferred.succeed(proceed, undefined);
      const first = yield* Fiber.join(one);
      expect(first).toMatchObject({ status: "cloning" });
      expect(record).toBe(`${first.projectId}.json`);
      expect(yield* Fiber.join(two)).toMatchObject({ projectId: first.projectId });
      expect(yield* unfinishedRecords).toEqual([record]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a stale record over a finished checkout never removes it or the notes beside it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, provisioning, ensure } = yield* setUp;
      yield* git(forge.root, ["clone", "--quiet", forge.origin, forge.destination]);
      yield* git(forge.destination, ["remote", "set-url", "origin", forge.remoteUrl]);
      const notes = path.join(forge.destination, "notes.txt");
      yield* fileSystem.writeFileString(notes, "mine\n");
      // A move's clone landed, then the restart came before its record went.
      const placeholder = ProjectId.make("project-landed");
      yield* (yield* ProjectService.ProjectService).create({
        commandId: CommandId.make("project-landed:create"),
        projectId: placeholder,
        title: "handoff-app",
        workspaceRoot: forge.destination,
      });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      yield* fileSystem.makeDirectory(path.join(stateDir, "handoff-clones"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(stateDir, "handoff-clones", `${placeholder}.json`),
        JSON.stringify({
          projectId: placeholder,
          handoffId: "earlier",
          remoteUrl: forge.remoteUrl,
          repositoryRoot: forge.destination,
          workspaceRoot: forge.destination,
        }),
      );
      const untouched = Effect.gen(function* () {
        expect(yield* fileSystem.readFileString(notes)).toBe("mine\n");
        expect((yield* git(forge.destination, ["rev-parse", "HEAD"])).trim()).toMatch(
          /^[0-9a-f]+$/,
        );
      });

      expect(yield* provisioning.preview(input)).toMatchObject({
        action: "existing",
        projectId: placeholder,
      });
      const elsewhere = yield* Effect.flip(
        ensure({
          ...input,
          handoffId: "one",
          expectedAction: "adopt",
          expectedWorkspaceRoot: path.join(forge.root, "accepted-elsewhere"),
        }),
      );
      expect(elsewhere.message).toContain("Review the move again");
      yield* untouched;
      expect(yield* unfinishedRecords).toEqual([`${placeholder}.json`]);
      const adopted = yield* ensure({
        ...input,
        handoffId: "one",
        expectedAction: "adopt",
        expectedWorkspaceRoot: forge.destination,
      });
      expect(adopted).toMatchObject({ status: "ready", projectId: placeholder });
      yield* untouched;
      expect(yield* unfinishedRecords).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a clone whose folder filled as its project registered leaves what filled it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge } = yield* setUp;
      const projects = yield* ProjectService.ProjectService;
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const head = path.join(forge.destination, ".git", "HEAD");
      const notes = path.join(forge.destination, "notes.txt");
      const hooks = ProjectCloneTracker.projectCloneHooks(projects);
      const projectId = ProjectId.make("project-filled");
      yield* tracker.start(
        {
          projectId,
          title: "handoff-app",
          createdAt: "2026-12-01T00:00:00.000Z",
          remoteUrl: forge.remoteUrl,
          destinationPath: forge.destination,
        },
        {
          ...hooks,
          // Registers, and meanwhile someone checks out into the folder: git never starts.
          createProject: (project) =>
            hooks
              .createProject(project)
              .pipe(
                Effect.andThen(
                  fileSystem
                    .makeDirectory(path.dirname(head), { recursive: true })
                    .pipe(
                      Effect.andThen(fileSystem.writeFileString(head, "ref: refs/heads/main\n")),
                      Effect.andThen(fileSystem.writeFileString(notes, "mine\n")),
                      Effect.orDie,
                    ),
                ),
              ),
        },
        { restrictProtocols: true, claimant: "handoff:one" },
      );
      const ended = yield* tracker.stream.pipe(
        Stream.map((clones) => clones.find((clone) => clone.projectId === projectId)),
        Stream.filter((clone) => clone?.phase === "failed"),
        Stream.runHead,
      );
      expect(Option.getOrThrow(ended)?.error).toContain("not empty");
      expect(yield* tracker.abandon(projectId)).toEqual(["handoff:one"]);
      expect(yield* fileSystem.readFileString(head)).toBe("ref: refs/heads/main\n");
      expect(yield* fileSystem.readFileString(notes)).toBe("mine\n");
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live("a fork adopted for a move is that move's project when it asks again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { forge, input, ensure } = yield* setUp;
      // The checkout here is of the fork, with the original as `upstream`, as forks are kept.
      const forkUrl = "git@forge.test:me/handoff-app.git";
      yield* git(forge.root, ["clone", "--quiet", forge.origin, forge.destination]);
      yield* git(forge.destination, ["remote", "set-url", "origin", forkUrl]);
      yield* git(forge.destination, ["remote", "add", "upstream", forge.remoteUrl]);
      const move = {
        ...input,
        remoteUrl: forkUrl,
        canonicalKey: sourceControlDefinitions.repositoryKeyFromRemote(forkUrl),
        handoffId: "one",
        expectedAction: "adopt" as const,
        expectedWorkspaceRoot: forge.destination,
      };
      const adopted = yield* ensure(move);
      expect(adopted).toMatchObject({ status: "ready", action: "adopt" });
      // Its answer was lost: asked again, the move finds the project it made.
      expect(yield* ensure(move)).toMatchObject({
        status: "ready",
        action: "existing",
        projectId: adopted.projectId,
      });
      expect((yield* projectsHere).map((project) => project.id)).toEqual([adopted.projectId]);
    }),
  ).pipe(Effect.provide(layerTest)),
);

/**
 * What a restart leaves of a move's clone cut short: its project at the empty folder, its
 * record, and git's half-written staging folder beside the folder.
 */
const leftByRestart = (forge: { readonly destination: string; readonly remoteUrl: string }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectId = ProjectId.make("project-cut-short");
    yield* fileSystem.makeDirectory(forge.destination, { recursive: true });
    const staging = path.join(path.dirname(forge.destination), ".t3-clone-cutshort");
    const partial = path.join(staging, path.basename(forge.destination));
    yield* fileSystem.makeDirectory(partial, { recursive: true });
    yield* git(partial, ["init", "--quiet"]);
    yield* git(partial, ["remote", "add", "origin", forge.remoteUrl]);
    yield* (yield* ProjectService.ProjectService).create({
      commandId: CommandId.make("project-cut-short:create"),
      projectId,
      title: "handoff-app",
      workspaceRoot: forge.destination,
    });
    yield* writeRecord({
      projectId,
      remoteUrl: forge.remoteUrl,
      repositoryRoot: forge.destination,
      workspaceRoot: forge.destination,
      stagingPath: staging,
    });
    return { projectId, staging };
  });

/** A record as a move's clone writes it, for a restart to find. */
const writeRecord = (record: {
  readonly projectId: ProjectId;
  readonly remoteUrl: string;
  readonly repositoryRoot: string;
  readonly workspaceRoot: string;
  readonly stagingPath?: string;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    yield* fileSystem.makeDirectory(path.join(stateDir, "handoff-clones"), { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(stateDir, "handoff-clones", `${record.projectId}.json`),
      JSON.stringify({ handoffId: "earlier", ...record }),
    );
  });

it.live(
  "a move interrupted as its failed clone is cleared still answers failed, cloning no more",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { forge, input, provisioning, ensure } = yield* setUp;
        const started = yield* countClones;
        // The repository is gone from the forge: git fails for good.
        const gone = path.join(forge.root, "gone.git");
        yield* fileSystem.rename(forge.origin, gone);
        // Clearing the failed clone away pauses as it forgets the move's record.
        const clearing = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const pausing = {
          ...fileSystem,
          remove: (file: string, options?: Parameters<FileSystem.FileSystem["remove"]>[1]) =>
            (file.includes("handoff-clones") && file.endsWith(".json")
              ? Deferred.succeed(clearing, undefined).pipe(Effect.andThen(Deferred.await(proceed)))
              : Effect.void
            ).pipe(Effect.andThen(fileSystem.remove(file, options))),
        } satisfies FileSystem.FileSystem;
        const move = yield* provisioning
          .ensure({ ...input, handoffId: "one" }, { wait: Duration.seconds(30), start: true })
          .pipe(Effect.provideService(FileSystem.FileSystem, pausing), Effect.forkChild);
        yield* Deferred.await(clearing);
        const interrupting = yield* Fiber.interrupt(move).pipe(Effect.forkChild);
        yield* Deferred.succeed(proceed, undefined);
        yield* Fiber.join(interrupting);
        // The forge is back, but the move remembers how its clone ended.
        yield* fileSystem.rename(gone, forge.origin);
        const again = yield* ensure({ ...input, handoffId: "one" });
        expect(again).toMatchObject({ status: "failed" });
        expect(again.detail).toContain("could not be cloned here");
        expect(started.size).toBe(1);
        expect(yield* projectsHere).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.live("a cut-short clone's folder someone filled since is refused and left as it is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, provisioning, ensure } = yield* setUp;
      const { projectId: placeholder, staging } = yield* leftByRestart(forge);
      // Someone started a repository of their own in the empty folder: no commit yet.
      yield* git(forge.destination, ["init", "--quiet"]);
      const notes = path.join(forge.destination, "notes.txt");
      yield* fileSystem.writeFileString(notes, "mine\n");
      const untouched = Effect.gen(function* () {
        expect(yield* fileSystem.readFileString(notes)).toBe("mine\n");
        expect(yield* fileSystem.exists(path.join(forge.destination, ".git", "config"))).toBe(true);
        expect((yield* projectsHere).map((project) => project.id)).toEqual([placeholder]);
        expect(yield* unfinishedRecords).toEqual([`${placeholder}.json`]);
        expect(yield* fileSystem.exists(staging)).toBe(true);
      });
      // The placeholder is no project to move into, nor to pick from the list.
      expect(yield* HandoffProjectProvisioning.unfinishedProjectIds(yield* projectsHere)).toEqual(
        new Set([placeholder]),
      );
      expect((yield* Effect.flip(provisioning.preview(input))).message).toContain(
        "already exists here and is not a clone of this repository",
      );
      const refused = yield* Effect.flip(
        ensure({
          ...input,
          handoffId: "one",
          expectedAction: "clone",
          expectedWorkspaceRoot: forge.destination,
        }),
      );
      expect(refused.message).toContain(
        "already exists here and is not a clone of this repository",
      );
      yield* untouched;
      // Git that cannot run at all says nothing of what is in the folder either.
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const failing = {
        ...driver,
        execute: (gitInput: GitVcsDriver.ExecuteGitInput) =>
          gitInput.operation === "HandoffProjectProvisioning.inspect"
            ? Effect.fail(
                new GitCommandError({
                  operation: gitInput.operation,
                  command: "git",
                  cwd: gitInput.cwd,
                  detail: "spawn git EACCES",
                }),
              )
            : driver.execute(gitInput),
      } satisfies GitVcsDriver.GitVcsDriver["Service"];
      yield* Effect.flip(
        ensure({ ...input, handoffId: "one", expectedAction: "clone" }).pipe(
          Effect.provideService(GitVcsDriver.GitVcsDriver, failing),
        ),
      );
      yield* untouched;
    }),
  ).pipe(Effect.provide(layerTest)),
);

// Asked again as previewed now (an adoption), or as accepted before the restart (a clone).
it.live.each(["adopt", "clone"] as const)(
  "a move's clone that landed before a restart opens its project at the move's folder, asked to %s",
  (expectedAction) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { forge, input, provisioning, ensure } = yield* setUp;
        const projects = yield* ProjectService.ProjectService;
        yield* git(forge.root, ["clone", "--quiet", forge.origin, forge.destination]);
        yield* git(forge.destination, ["remote", "set-url", "origin", forge.remoteUrl]);
        const notes = path.join(forge.destination, "notes.txt");
        yield* fileSystem.writeFileString(notes, "mine\n");
        // The checkout landed, and the restart came before its project moved to the folder.
        const placeholder = ProjectId.make("project-landed");
        yield* projects.create({
          commandId: CommandId.make("project-landed:create"),
          projectId: placeholder,
          title: "handoff-app",
          workspaceRoot: forge.destination,
        });
        const folder = path.join(forge.destination, "packages", "app");
        yield* writeRecord({
          projectId: placeholder,
          remoteUrl: forge.remoteUrl,
          repositoryRoot: forge.destination,
          workspaceRoot: folder,
        });
        // The list would offer the project at the repository's root; provisioning settles it.
        expect(yield* HandoffProjectProvisioning.unfinishedProjectIds(yield* projectsHere)).toEqual(
          new Set([placeholder]),
        );
        const move = { ...input, subdirectory: "packages/app" };
        // No project to start in by id: one there now would open at the repository's root.
        expect(yield* provisioning.preview(move)).toMatchObject({
          action: "adopt",
          projectId: null,
          workspaceRoot: folder,
          subdirectory: "packages/app",
        });
        const ready = yield* ensure({
          ...move,
          handoffId: "one",
          expectedAction,
          expectedWorkspaceRoot: folder,
        });
        expect(ready).toMatchObject({
          status: "ready",
          projectId: placeholder,
          workspaceRoot: folder,
        });
        expect(Option.getOrThrow(yield* projects.getById(placeholder)).workspaceRoot).toBe(folder);
        expect((yield* projectsHere).map((project) => project.id)).toEqual([placeholder]);
        expect(yield* fileSystem.readFileString(notes)).toBe("mine\n");
        expect(yield* unfinishedRecords).toEqual([]);
        expect(yield* HandoffProjectProvisioning.unfinishedProjectIds(yield* projectsHere)).toEqual(
          new Set(),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.live(
  "a landed unsettled clone for one folder lets another folder adopt and refuses the root",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { forge, input, provisioning, ensure } = yield* setUp;
        const projects = yield* ProjectService.ProjectService;
        yield* git(forge.root, ["clone", "--quiet", forge.origin, forge.destination]);
        yield* git(forge.destination, ["remote", "set-url", "origin", forge.remoteUrl]);
        const otherFolder = path.join(forge.destination, "packages", "web");
        yield* fileSystem.makeDirectory(otherFolder, { recursive: true });
        const placeholder = ProjectId.make("project-landed-app");
        yield* projects.create({
          commandId: CommandId.make("project-landed-app:create"),
          projectId: placeholder,
          title: "handoff-app",
          workspaceRoot: forge.destination,
        });
        yield* writeRecord({
          projectId: placeholder,
          remoteUrl: forge.remoteUrl,
          repositoryRoot: forge.destination,
          workspaceRoot: path.join(forge.destination, "packages", "app"),
        });

        // Asking for the repository root conflicts with the unsettled placeholder sitting there.
        const rootRefused = yield* provisioning.preview(input).pipe(Effect.flip);
        expect(rootRefused.message).toContain(forge.destination);

        // Asking for another valid subdirectory adopts that subdirectory without hijacking the placeholder.
        const otherMove = { ...input, subdirectory: "packages/web" };
        expect(yield* provisioning.preview(otherMove)).toMatchObject({
          action: "adopt",
          projectId: null,
          workspaceRoot: otherFolder,
          subdirectory: "packages/web",
        });
        const adopted = yield* ensure({
          ...otherMove,
          handoffId: "other-sub",
          expectedAction: "adopt",
          expectedWorkspaceRoot: otherFolder,
        });
        expect(adopted).toMatchObject({
          status: "ready",
          action: "adopt",
          workspaceRoot: otherFolder,
          subdirectory: "packages/web",
        });
        expect(adopted.projectId).not.toBe(placeholder);
        expect(Option.getOrThrow(yield* projects.getById(placeholder)).workspaceRoot).toBe(
          forge.destination,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.live(
  "a cut-short clone's placeholder below an earlier base folder is no project to move into",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { forge, input, provisioning, ensure } = yield* setUp;
        const { projectId: placeholder } = yield* leftByRestart(forge);
        // Someone started this repository in the folder, with no commit: the clone is blocked.
        yield* git(forge.destination, ["init", "--quiet"]);
        yield* git(forge.destination, ["remote", "add", "origin", forge.remoteUrl]);
        // A restart reads the folder afresh: its placeholder now names this repository.
        yield* (yield* ProjectEnrichmentService.ProjectEnrichmentService).refreshRepositoryIdentity(
          forge.destination,
        );
        const newBase = path.join(forge.root, "new-projects");
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          addProjectBaseDirectory: newBase,
        });
        const destination = path.join(newBase, "handoff-app");
        const preview = yield* provisioning.preview(input);
        expect(preview).toMatchObject({
          action: "clone",
          projectId: null,
          workspaceRoot: destination,
        });
        const cloned = yield* ensure({
          ...input,
          handoffId: "one",
          expectedAction: "clone",
          expectedWorkspaceRoot: preview.workspaceRoot,
        });
        expect(cloned).toMatchObject({
          status: "ready",
          action: "clone",
          workspaceRoot: destination,
        });
        expect(cloned.projectId).not.toBe(placeholder);
        expect(yield* fileSystem.exists(path.join(destination, "app.ts"))).toBe(true);
        // The blocked folder and its placeholder stay as they were.
        expect(yield* fileSystem.exists(path.join(forge.destination, "app.ts"))).toBe(false);
        expect(yield* HandoffProjectProvisioning.unfinishedProjectIds(yield* projectsHere)).toEqual(
          new Set([placeholder]),
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.live("a move's project moved elsewhere while its clone runs stays when the move lets go", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, provisioning, ensure } = yield* setUp;
      const projects = yield* ProjectService.ProjectService;
      yield* fileSystem.writeFileString(forge.hold, "");
      const first = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
      expect(first).toMatchObject({ status: "cloning" });
      const elsewhere = path.join(forge.root, "elsewhere");
      yield* fileSystem.makeDirectory(elsewhere);
      yield* projects.update({
        commandId: CommandId.make("project-cloning:move"),
        projectId: first.projectId!,
        workspaceRoot: elsewhere,
      });
      yield* provisioning.cancel("one");
      const moved = Option.getOrThrow(yield* projects.getById(first.projectId!));
      expect(moved.deletedAt).toBeNull();
      expect(path.basename(moved.workspaceRoot)).toBe("elsewhere");
      expect(yield* unfinishedRecords).toEqual([]);
      // Git's staging folder went with the clone; the empty folders it made went too.
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live(
  "a checkout that landed stays, with notes added to it, when its project fails to settle",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { forge } = yield* setUp;
        const projects = yield* ProjectService.ProjectService;
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const notes = path.join(forge.destination, "notes.txt");
        const projectId = ProjectId.make("project-unsettled");
        const hooks = ProjectCloneTracker.projectCloneHooks(projects);
        yield* tracker.start(
          {
            projectId,
            title: "handoff-app",
            createdAt: "2026-12-01T00:00:00.000Z",
            remoteUrl: forge.remoteUrl,
            destinationPath: forge.destination,
          },
          {
            ...hooks,
            // Someone writes into the checkout once it landed, then the project fails to settle.
            onCloned: () =>
              fileSystem
                .writeFileString(notes, "mine\n")
                .pipe(
                  Effect.orDie,
                  Effect.andThen(
                    Effect.fail(
                      new ProjectCloneTracker.ProjectCloneFinishError({ detail: "Not settled." }),
                    ),
                  ),
                ),
          },
          { restrictProtocols: true, claimant: "handoff:one" },
        );
        const ended = yield* tracker.stream.pipe(
          Stream.map((clones) => clones.find((clone) => clone.projectId === projectId)),
          Stream.filter((clone) => clone?.phase === "failed"),
          Stream.runHead,
        );
        expect(Option.getOrThrow(ended)?.error).toBe("Not settled.");
        expect(yield* tracker.abandon(projectId)).toEqual(["handoff:one"]);
        expect(yield* fileSystem.readFileString(notes)).toBe("mine\n");
        expect(yield* fileSystem.exists(path.join(forge.destination, "app.ts"))).toBe(true);
        expect(yield* fileSystem.readDirectory(forge.baseDirectory)).toEqual(["handoff-app"]);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.live("a move accepted as an adoption leaves another move's failed clone to that move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, ensure } = yield* setUp;
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* fileSystem.writeFileString(forge.hold, "");
      const one = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
      yield* fileSystem.rename(forge.origin, path.join(forge.root, "gone.git"));
      yield* fileSystem.remove(forge.hold);
      yield* tracker.stream.pipe(
        Stream.filter((clones) =>
          clones.some((clone) => clone.projectId === one.projectId && clone.phase === "failed"),
        ),
        Stream.runHead,
      );
      const adopting = yield* Effect.flip(
        ensure({
          ...input,
          handoffId: "two",
          expectedAction: "adopt",
          expectedWorkspaceRoot: forge.destination,
        }),
      );
      expect(adopting.message).toContain("Review the move again");
      expect(yield* tracker.get(one.projectId!)).toMatchObject({ phase: "failed" });
      expect((yield* projectsHere).map((project) => project.id)).toEqual([one.projectId]);
      // The move that started it still learns how it ended, and clears it away.
      const failed = yield* ensure({ ...input, handoffId: "one" });
      expect(failed).toMatchObject({ status: "failed" });
      expect(failed.detail).toContain("could not be cloned here");
      expect(yield* tracker.get(one.projectId!)).toBeNull();
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.live(
  "a checkout that arrives in the folder while git clones stays, with the notes beside it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { forge, input, ensure } = yield* setUp;
        yield* fileSystem.writeFileString(forge.hold, "");
        const first = yield* ensure({ ...input, handoffId: "one" }, Duration.millis(100));
        expect(first).toMatchObject({ status: "cloning" });
        // Someone checks out into the folder while git still waits on the forge.
        const head = path.join(forge.destination, ".git", "HEAD");
        const notes = path.join(forge.destination, "notes.txt");
        yield* fileSystem.makeDirectory(path.dirname(head), { recursive: true });
        yield* fileSystem.writeFileString(head, "ref: refs/heads/main\n");
        yield* fileSystem.writeFileString(notes, "mine\n");
        yield* fileSystem.remove(forge.hold);
        const failed = yield* ensure({ ...input, handoffId: "one" });
        expect(failed).toMatchObject({ status: "failed" });
        expect(failed.detail).toContain("Something else arrived in the destination folder");
        expect(yield* fileSystem.readFileString(head)).toBe("ref: refs/heads/main\n");
        expect(yield* fileSystem.readFileString(notes)).toBe("mine\n");
        expect(yield* fileSystem.readDirectory(path.join(forge.destination, ".git"))).toEqual([
          "HEAD",
        ]);
        // Git's own copy went with the clone; nothing else of it is left beside the folder.
        expect(yield* fileSystem.readDirectory(forge.baseDirectory)).toEqual(["handoff-app"]);
        expect(yield* projectsHere).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.live("a cut-short clone's project moved to another folder since stays as a move clones", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { forge, input, ensure } = yield* setUp;
      const projects = yield* ProjectService.ProjectService;
      const { projectId: placeholder, staging } = yield* leftByRestart(forge);
      const elsewhere = path.join(forge.root, "elsewhere");
      yield* fileSystem.makeDirectory(elsewhere);
      yield* projects.update({
        commandId: CommandId.make("project-cut-short:move"),
        projectId: placeholder,
        workspaceRoot: elsewhere,
      });
      const cloned = yield* ensure({
        ...input,
        handoffId: "one",
        expectedAction: "clone",
        expectedWorkspaceRoot: forge.destination,
      });
      expect(cloned).toMatchObject({ status: "ready", action: "clone" });
      const moved = Option.getOrThrow(yield* projects.getById(placeholder));
      expect(path.basename(moved.workspaceRoot)).toBe("elsewhere");
      expect(yield* fileSystem.exists(path.join(forge.destination, "app.ts"))).toBe(true);
      expect(yield* unfinishedRecords).toEqual([]);
      expect(yield* fileSystem.exists(staging)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTest)),
);
