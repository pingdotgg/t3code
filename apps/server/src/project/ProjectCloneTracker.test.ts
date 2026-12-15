import { SourceControlProviderKind } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  type SourceControlCloneProtocol,
  SourceControlRepositoryError,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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

function makeHarness(options?: {
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  /** Destinations whose empty folders cleanup asked to remove. */
  const unprepared: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
  };
  const layer = ProjectCloneTracker.layer.pipe(
    Layer.provide(
      Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
        prepareClone: (input) =>
          Effect.succeed({
            destinationPath: input.destinationPath,
            remoteUrl: input.remoteUrl ?? "",
            cloneUrl: input.remoteUrl ?? "",
            repository: null,
            destinationExisted: false,
            createdDirectories: [],
          }),
        // As git's clone does: the checkout lands only once git succeeded.
        cloneRepository: (input, cloneOptions) =>
          (
            options?.clone?.(input, cloneOptions) ??
            Effect.succeed({
              cwd: input.destinationPath,
              remoteUrl: input.remoteUrl ?? "",
              repository: null,
            })
          ).pipe(Effect.tap(() => cloneOptions?.onLanded ?? Effect.void)),
        unprepareClone: (prepared) =>
          Effect.sync(() => void unprepared.push(prepared.destinationPath)),
      }),
    ),
  );
  return { layer, hooks, created, cloned, unprepared };
}

describe("ProjectCloneTracker", () => {
  it.effect("creates the project first and reports the clone through the stream", () => {
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          yield* (
            options?.onProgress?.({ stage: "receiving", percent: 40, detail: "1 MiB" }) ??
            Effect.void
          );
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const collected = yield* tracker.stream.pipe(
        Stream.takeUntil((clones) => clones[0]?.phase === "done"),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;

      const result = yield* tracker.start(startInput, harness.hooks);
      expect(result.cwd).toBe("/workspace/t3code");
      expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/t3code" }]);

      yield* Effect.yieldNow;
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
      yield* Effect.yieldNow;
      const failed = yield* tracker.get(projectId);
      expect(failed).toMatchObject({ phase: "failed", error: "fatal: repository not found" });

      expect(yield* tracker.retry(projectId)).toBe(true);
      expect(harness.unprepared).toEqual(["/workspace/t3code"]);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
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
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.error).toBe(`${"a".repeat(997)}…`);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cancel interrupts the clone and removes only folders it left empty", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      expect(harness.unprepared).toEqual(["/workspace/t3code"]);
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

      const cancelled = yield* tracker.cancel(projectId).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(settled, undefined);
      expect(yield* Fiber.join(cancelled)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.unprepared).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hands git the credential-bearing URL while snapshots carry the redacted one", () => {
    const cloneUrls: Array<string> = [];
    const harness = makeHarness({
      clone: (input) =>
        Effect.sync(() => {
          cloneUrls.push(input.remoteUrl ?? "");
          return { cwd: input.destinationPath, remoteUrl: "", repository: null };
        }),
    });
    const layer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
          prepareClone: (input) =>
            Effect.succeed({
              destinationPath: input.destinationPath,
              remoteUrl: "https://github.com/octocat/t3code.git",
              cloneUrl: "https://user:s3cret@github.com/octocat/t3code.git",
              repository: null,
              destinationExisted: false,
              createdDirectories: [],
            }),
          cloneRepository: (input) =>
            Effect.sync(() => {
              cloneUrls.push(input.remoteUrl ?? "");
              return { cwd: input.destinationPath, remoteUrl: "", repository: null };
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const result = yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect(result.remoteUrl).toBe("https://github.com/octocat/t3code.git");
      expect(cloneUrls).toEqual(["https://user:s3cret@github.com/octocat/t3code.git"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("discard forgets a project's clone when the project is deleted", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.unprepared).toEqual(["/workspace/t3code"]);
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
    // The failed clone's project still owns the destination, and may take the clone.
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
      reuseProject: () => Effect.succeed(true),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("failed");

      const second = ProjectId.make("project-2");
      const result = yield* tracker.start({ ...startInput, projectId: second }, conflictingHooks);
      expect(result.projectId).toBe(projectId);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(yield* tracker.get(second)).toBeNull();
      expect(harness.cloned).toEqual([projectId]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("never hands a clone to another project at the destination unless allowed", () => {
    const harness = makeHarness();
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      createProject: (input) =>
        Effect.fail(
          new ProjectConflictError({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            conflictingProjectId: ProjectId.make("project-unrelated"),
          }),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, hooks));
      expect(error.message).toContain("project-unrelated");
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(yield* tracker.get(ProjectId.make("project-unrelated"))).toBeNull();
      expect(harness.cloned).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect(
    "a project that cannot settle on its checkout leaves the clone failed, not done",
    () => {
      const harness = makeHarness();
      const hooks: ProjectCloneTracker.ProjectCloneHooks = {
        ...harness.hooks,
        onCloned: () =>
          Effect.fail(
            new ProjectCloneTracker.ProjectCloneFinishError({
              detail: "The cloned repository has no folder apps/web.",
            }),
          ),
      };
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        yield* tracker.start({ ...startInput, subdirectory: "apps/web" }, hooks);
        yield* Effect.yieldNow;
        expect(yield* tracker.get(projectId)).toMatchObject({
          phase: "failed",
          error: "The cloned repository has no folder apps/web.",
        });
      }).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect("a clone started for callers stops only when its last caller lets go", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    const deleted: Array<ProjectId> = [];
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      deleteProject: (target) => Effect.sync(() => void deleted.push(target.projectId)),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, hooks, { restrictProtocols: true, claimant: "move-a" });
      yield* Effect.yieldNow;
      const join = (claimant: string, restrictProtocols = true) =>
        tracker.join({
          destinationPath: startInput.destinationPath,
          cloneUrl: startInput.remoteUrl,
          subdirectory: null,
          restrictProtocols,
          claimant,
        });
      expect(yield* join("move-b")).toMatchObject({ compatible: true, claimed: true });
      // Another URL into the same folder is not the same clone.
      expect(
        yield* tracker.join({
          destinationPath: startInput.destinationPath,
          cloneUrl: "git@github.com:octocat/other.git",
          subdirectory: null,
          restrictProtocols: true,
          claimant: "move-c",
        }),
      ).toMatchObject({ compatible: false, claimed: false });

      expect(yield* tracker.release("move-a")).toMatchObject({ stopped: false });
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
      expect(yield* tracker.release("move-b")).toMatchObject({ stopped: true });
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(deleted).toEqual([projectId]);
      expect(harness.unprepared).toContain("/workspace/t3code");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a caller joining while the last one lets go never claims the clone it stops", () => {
    const stopping = Deferred.makeUnsafe<void>();
    const stopped = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: () =>
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Deferred.await(stopped))),
          ),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks, {
        restrictProtocols: true,
        claimant: "move-a",
      });
      yield* Effect.yieldNow;
      const releasing = yield* tracker.release("move-a").pipe(Effect.forkChild);
      yield* Deferred.await(stopping);
      const joining = yield* tracker
        .join({
          destinationPath: startInput.destinationPath,
          cloneUrl: startInput.remoteUrl,
          subdirectory: null,
          restrictProtocols: true,
          claimant: "move-b",
        })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(stopped, undefined);
      expect(yield* Fiber.join(releasing)).toMatchObject({ stopped: true });
      expect(yield* Fiber.join(joining)).toBeNull();
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a caller the clone found does not suit never claims it", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks, {
        restrictProtocols: true,
        claimant: "move-a",
      });
      yield* Effect.yieldNow;
      const refused = yield* tracker.join({
        destinationPath: startInput.destinationPath,
        cloneUrl: startInput.remoteUrl,
        subdirectory: null,
        restrictProtocols: true,
        claimant: "move-b",
        accepts: (clone) => clone.phase !== "running",
      });
      expect(refused).toMatchObject({ compatible: true, accepted: false, claimed: false });
      // Not move-b's: the first move letting go stops it.
      expect(yield* tracker.release("move-a")).toMatchObject({ stopped: true });
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a person's clone cannot be stopped by a caller joining it", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const joined = yield* tracker.join({
        destinationPath: startInput.destinationPath,
        cloneUrl: startInput.remoteUrl,
        subdirectory: null,
        restrictProtocols: false,
        claimant: "move-a",
      });
      expect(joined).toMatchObject({ compatible: true, claimed: false });
      expect(yield* tracker.release("move-a")).toBeNull();
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a second clone into a destination that is still cloning", () => {
    const harness = makeHarness({ clone: () => Effect.never });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
      );
      expect(error.message).toContain("already in progress");
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not create a project when the clone cannot be prepared", () => {
    const harness = makeHarness();
    const layer = ProjectCloneTracker.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
          prepareClone: () =>
            Effect.fail(
              new SourceControlRepositoryError({
                operation: "cloneRepository",
                provider: SourceControlProviderKind.make("unknown"),
                detail: "Destination path already exists and is not empty.",
              }),
            ),
        }),
      ),
    );
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(error.message).toContain("not empty");
      expect(harness.created).toEqual([]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect("a checkout that landed is never removed when its project fails to settle", () => {
    let clones = 0;
    const harness = makeHarness({
      clone: (input) =>
        Effect.sync(() => {
          clones += 1;
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    const deleted: Array<unknown> = [];
    let settles = 0;
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: () =>
        Effect.suspend(() =>
          ++settles === 1
            ? Effect.fail(
                new ProjectCloneTracker.ProjectCloneFinishError({ detail: "Not settled." }),
              )
            : Effect.void,
        ),
      deleteProject: (target) => Effect.sync(() => void deleted.push(target)),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, subdirectory: "apps/web" }, hooks, {
        claimant: "move-a",
      });
      yield* Effect.yieldNow;
      expect(yield* tracker.get(projectId)).toMatchObject({
        phase: "failed",
        error: "Not settled.",
      });
      // The checkout is in the destination, where anyone may have added files since.
      expect(yield* tracker.abandon(projectId)).toEqual(["move-a"]);
      expect(harness.unprepared).toEqual([]);
      expect(deleted).toEqual([
        { projectId, repositoryRoot: "/workspace/t3code", subdirectory: "apps/web" },
      ]);

      // A person's clone that failed to settle is retried by settling again, never re-cloning.
      settles = 0;
      yield* tracker.start(startInput, hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("failed");
      expect(yield* tracker.retry(projectId)).toBe(true);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(clones).toBe(2);
      expect(settles).toBe(2);

      settles = 0;
      yield* tracker.start(startInput, hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.phase).toBe("failed");
      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.unprepared).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });
});
