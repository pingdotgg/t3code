import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type ProjectCloneSnapshot,
  ProjectId,
  type SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import { ProjectConflictError } from "./ProjectService.ts";

const projectId = ProjectId.make("project-1");
const startInput = {
  projectId,
  title: "t3code",
  createdAt: "2026-01-01T00:00:00.000Z",
  remoteUrl: "git@github.com:octocat/t3code.git",
  destinationPath: "/workspace/t3code",
};

function makeRepositoryService(
  overrides: Partial<SourceControlRepositoryService.SourceControlRepositoryService["Service"]> = {},
) {
  return Layer.succeed(
    SourceControlRepositoryService.SourceControlRepositoryService,
    SourceControlRepositoryService.SourceControlRepositoryService.of({
      lookupRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      prepareClone: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          cloneUrl: input.remoteUrl ?? "",
          repository: null,
          existingCheckout: false,
        }),
      cloneRepository: (input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      discardClone: () => Effect.void,
      publishRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      publishHost: () => Effect.die("unused in ProjectCloneTracker tests"),
      ...overrides,
    }),
  );
}

function makeHarness(options?: {
  readonly prepare?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["prepareClone"];
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  const discarded: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
  };
  const layer = ProjectCloneTracker.layer.pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(
      makeRepositoryService({
        ...(options?.prepare === undefined ? {} : { prepareClone: options.prepare }),
        ...(options?.clone === undefined ? {} : { cloneRepository: options.clone }),
        discardClone: (destination) => Effect.sync(() => void discarded.push(destination)),
      }),
    ),
  );
  return { layer, hooks, created, cloned, discarded };
}

const awaitPhase = (
  tracker: ProjectCloneTracker.ProjectCloneTracker["Service"],
  id: ProjectId,
  phase: ProjectCloneSnapshot["phase"],
) =>
  tracker.stream.pipe(
    Stream.map((clones) => clones.find((clone) => clone.projectId === id)),
    Stream.filter((clone): clone is ProjectCloneSnapshot => clone?.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const hangingClone = () => {
  const started = Deferred.makeUnsafe<void>();
  return {
    started,
    clone: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  };
};

describe("ProjectCloneTracker", () => {
  it.effect("creates the project first and reports the clone through the stream", () => {
    const progressed = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          yield* (
            options?.onProgress?.({ stage: "receiving", percent: 40, detail: "1 MiB" }) ??
            Effect.void
          );
          yield* Deferred.succeed(progressed, undefined);
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const collected = yield* tracker.stream.pipe(
        Stream.takeUntil((clones) => clones[0]?.phase === "done"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      const result = yield* tracker.start(startInput, harness.hooks);
      expect(result.cwd).toBe("/workspace/t3code");
      expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/t3code" }]);

      yield* Deferred.await(progressed);
      const running = yield* tracker.get(projectId);
      expect(running).toMatchObject({ phase: "running", stage: "receiving", percent: 40 });

      yield* Deferred.succeed(release, undefined);
      const lists = yield* Fiber.join(collected);
      const final = lists.at(-1)?.[0];
      expect(final).toMatchObject({ phase: "done", percent: 100 });
      expect(harness.cloned).toEqual([projectId]);

      yield* TestClock.adjust("31 seconds");
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("keeps a failed clone with git's own explanation and retries it", () => {
    const protocols: Array<SourceControlCloneProtocol | undefined> = [];
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() => {
          protocols.push(input.protocol);
          return protocols.length === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              });
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, protocol: "ssh" }, harness.hooks);
      const failed = yield* awaitPhase(tracker, projectId, "failed");
      expect(failed).toMatchObject({ phase: "failed", error: "fatal: repository not found" });

      expect(yield* tracker.retry(projectId)).toBe(true);
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(protocols).toEqual(["ssh", "ssh"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("clamps a long failure without splitting an emoji", () => {
    const detail = `${"a".repeat(997)}👍🏽b`;
    const harness = makeHarness({
      clone: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail,
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).error).toBe(`${"a".repeat(997)}…`);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cancel interrupts the clone and removes the partial checkout", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
      expect(yield* tracker.cancel(projectId)).toBe(false);
      expect(yield* tracker.retry(projectId)).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports done only after the project settles, and a late cancel keeps it", () => {
    const settling = Deferred.makeUnsafe<void>();
    const settled = Deferred.makeUnsafe<void>();
    const subdirectories: Array<string | null> = [];
    const harness = makeHarness();
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: (input) =>
        Effect.gen(function* () {
          subdirectories.push(input.subdirectory);
          yield* Deferred.succeed(settling, undefined);
          yield* Deferred.await(settled);
        }),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, subdirectory: "apps/web" }, hooks);
      yield* Deferred.await(settling);
      expect(subdirectories).toEqual(["apps/web"]);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");

      const cancelled = yield* tracker
        .cancel(projectId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(settled, undefined);
      expect(yield* Fiber.join(cancelled)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hands git the credential-bearing URL while snapshots carry the redacted one", () => {
    const cloneUrls: Array<string> = [];
    const harness = makeHarness({
      prepare: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: "https://github.com/octocat/t3code.git",
          cloneUrl: "https://user:s3cret@github.com/octocat/t3code.git",
          repository: null,
          existingCheckout: false,
        }),
      clone: (input) =>
        Effect.sync(() => {
          cloneUrls.push(input.remoteUrl ?? "");
          return { cwd: input.destinationPath, remoteUrl: "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const result = yield* tracker.start(startInput, harness.hooks);
      yield* awaitPhase(tracker, projectId, "done");
      expect(result.remoteUrl).toBe("https://github.com/octocat/t3code.git");
      expect(cloneUrls).toEqual(["https://user:s3cret@github.com/octocat/t3code.git"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("discard forgets a project's clone when the project is deleted", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.discarded).toEqual(["/workspace/t3code"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a fresh clone into a failed clone's destination supersedes it", () => {
    let attempts = 0;
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              }),
        ),
    });
    // The failed clone's project still owns the destination.
    const conflictingHooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      createProject: (input) =>
        Effect.fail(
          new ProjectConflictError({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            conflictingProjectId: projectId,
          }),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).phase).toBe("failed");

      const second = ProjectId.make("project-2");
      const result = yield* tracker.start({ ...startInput, projectId: second }, conflictingHooks);
      expect(result.projectId).toBe(projectId);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(yield* tracker.get(second)).toBeNull();
      expect(harness.cloned).toEqual([projectId]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a second clone into a destination that is still cloning", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
      );
      expect(error.message).toContain("already in progress");
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  describe("a checkout of the same repository already at the destination", () => {
    const existingCheckout = (clones: Array<string>, isExisting = () => true) =>
      makeHarness({
        prepare: (input, options) =>
          Effect.succeed({
            destinationPath: input.destinationPath,
            remoteUrl: input.remoteUrl ?? "",
            cloneUrl: input.remoteUrl ?? "",
            repository: null,
            existingCheckout: options?.acceptExistingCheckout === true && isExisting(),
          }),
        clone: (input) =>
          Effect.suspend(() => {
            clones.push(input.destinationPath);
            return isExisting()
              ? Effect.succeed({ cwd: input.destinationPath, remoteUrl: "", repository: null })
              : Effect.fail(
                  new SourceControlRepositoryError({
                    operation: "cloneRepository",
                    provider: SourceControlProviderKind.make("unknown"),
                    detail: "error: unable to write file README.md",
                  }),
                );
          }),
      });

    it.effect("becomes the project at its subdirectory without cloning and reports done", () => {
      const clones: Array<string> = [];
      const harness = existingCheckout(clones);
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clone-existing-" });
        yield* fs.makeDirectory(`${root}/apps/web`, { recursive: true });
        yield* Effect.gen(function* () {
          const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
          const result = yield* tracker.start(
            { ...startInput, destinationPath: root, subdirectory: "apps/web" },
            harness.hooks,
          );
          expect(result).toMatchObject({ projectId, cwd: root });
          expect(harness.created).toEqual([{ projectId, workspaceRoot: `${root}/apps/web` }]);
          expect(harness.cloned).toEqual([]);
          expect(yield* tracker.get(projectId)).toMatchObject({ phase: "done", percent: 100 });
          expect(clones).toEqual([]);

          yield* TestClock.adjust("31 seconds");
          expect(yield* tracker.get(projectId)).toBeNull();
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer));
    });

    it.effect("refuses a folder whose earlier clone did not finish", () => {
      let existing = false;
      const harness = existingCheckout([], () => existing);
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(startInput, harness.hooks);
        yield* awaitPhase(tracker, projectId, "failed");

        existing = true;
        const error = yield* Effect.flip(
          tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
        );
        expect(error.message).toContain("did not finish");
        expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/t3code" }]);
        expect((yield* tracker.get(projectId))?.phase).toBe("failed");
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("opens as the project that already owns the folder", () => {
      const harness = existingCheckout([]);
      const owner = ProjectId.make("project-owner");
      const hooks: ProjectCloneTracker.ProjectCloneHooks = {
        ...harness.hooks,
        createProject: (input) =>
          Effect.fail(
            new ProjectConflictError({
              projectId: input.projectId,
              workspaceRoot: input.workspaceRoot,
              conflictingProjectId: owner,
            }),
          ),
      };
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const result = yield* tracker.start(startInput, hooks);
        expect(result.projectId).toBe(owner);
        // The owner's folder is not moved, so its threads keep their working directory.
        expect(harness.cloned).toEqual([]);
        expect((yield* tracker.get(owner))?.phase).toBe("done");
        expect(yield* tracker.get(projectId)).toBeNull();
      }).pipe(Effect.provide(harness.layer));
    });

    it.effect("refuses when the project that owns the folder is still cloning", () => {
      const hanging = hangingClone();
      const owner = ProjectId.make("project-owner");
      const harness = makeHarness({
        prepare: (input, options) =>
          Effect.succeed({
            destinationPath: input.destinationPath,
            remoteUrl: input.remoteUrl ?? "",
            cloneUrl: input.remoteUrl ?? "",
            repository: null,
            existingCheckout:
              options?.acceptExistingCheckout === true &&
              input.destinationPath === startInput.destinationPath,
          }),
        clone: hanging.clone,
      });
      const hooks: ProjectCloneTracker.ProjectCloneHooks = {
        ...harness.hooks,
        createProject: (input) =>
          input.projectId === owner
            ? Effect.void
            : Effect.fail(
                new ProjectConflictError({
                  projectId: input.projectId,
                  workspaceRoot: input.workspaceRoot,
                  conflictingProjectId: owner,
                }),
              ),
      };
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start(
          { ...startInput, projectId: owner, destinationPath: "/workspace/t3code/apps/web" },
          hooks,
        );
        yield* Deferred.await(hanging.started);
        const error = yield* Effect.flip(tracker.start(startInput, hooks));
        expect(error.message).toContain("already in progress");
        expect((yield* tracker.get(owner))?.phase).toBe("running");
      }).pipe(Effect.provide(harness.layer));
    });
  });

  it.effect("does not create a project when the clone cannot be prepared", () => {
    const harness = makeHarness({
      prepare: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "Destination path already exists and is not empty.",
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(error.message).toContain("not empty");
      expect(harness.created).toEqual([]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });
});
