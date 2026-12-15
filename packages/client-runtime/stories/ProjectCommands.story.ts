import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  ProjectId,
  ProjectReadFileError,
  ProjectReadFileResult,
  WS_METHODS,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";

import type { EnvironmentProject } from "../src/state/models.ts";
import { createProjectEnvironmentAtoms } from "../src/state/projectCommands.ts";
import * as Story from "../testkit/story/Story.ts";

const encodeReadFileResult = Schema.encodeSync(ProjectReadFileResult);
const encodeReadFileError = Schema.encodeSync(ProjectReadFileError);

const ENV_ID = EnvironmentId.make("target");
const SCRATCH_PROJECT_ID = ProjectId.make("scratch");

const TARGET_HOST = Story.Host.define(ENV_ID, {
  label: "Target Host",
  httpBaseUrl: "https://target.example.test",
});

const SCRATCH_PROJECT: EnvironmentProject = {
  id: SCRATCH_PROJECT_ID,
  environmentId: ENV_ID,
  title: "Scratch",
  workspaceRoot: "/scratch",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T12:00:00.000Z",
  updatedAt: "2026-10-01T12:00:00.000Z",
  isScratch: true,
};

const makeAtomRuntime = Effect.fn("ProjectCommandsStory.makeAtomRuntime")(function* (
  state: Story.ClientStoryState,
) {
  const clock = yield* Clock.Clock;
  const scheduler = yield* Scheduler.Scheduler;
  return Atom.runtime(
    Layer.mergeAll(
      state.runtimeLayer(),
      Layer.succeed(Clock.Clock, clock),
      Layer.succeed(Scheduler.Scheduler, scheduler),
    ),
  );
});

describe("Spec: Project Commands and Optimistic File Overlays", () => {
  it.effect(
    "reopens files with SWR, manages optimistic file overlays, and waits for openScratch store arrival",
    () => {
      const fileContents = new Map([
        ["foo", "old"],
        ["bar", "old"],
      ]);
      let fooReads = 0;
      let failReads = false;
      const ensureScratchCalled = Deferred.makeUnsafe<void>();

      return Story.make({ name: "project-read-overlay-and-scratch", hosts: [TARGET_HOST] })(
        Story.Host.configure(TARGET_HOST, "serve project readFile and ensureScratch", (host) => {
          host.setSessionOverride({
            authenticated: true,
            scopes: [AuthFilesystemWriteScope],
            permissions: [AuthFilesystemWriteScope],
          });
          host.setRpcHandler(WS_METHODS.projectsReadFile, ({ socket, request }) =>
            Effect.sync(() => {
              const relativePath =
                request.payload !== null &&
                typeof request.payload === "object" &&
                "relativePath" in request.payload &&
                typeof request.payload.relativePath === "string"
                  ? request.payload.relativePath
                  : "foo";
              if (failReads) {
                socket.sendExitFail(
                  request.id,
                  encodeReadFileError(
                    new ProjectReadFileError({
                      cwd: "/repo",
                      relativePath,
                      failure: "operation_failed",
                    }),
                  ),
                );
                return;
              }
              if (relativePath === "foo") fooReads += 1;
              const contents = fileContents.get(relativePath) ?? "";
              socket.sendExitSuccess(
                request.id,
                encodeReadFileResult({
                  relativePath,
                  byteLength: contents.length,
                  contents,
                  truncated: false,
                }),
              );
            }),
          );
          host.setRpcHandler(WS_METHODS.projectsEnsureScratch, ({ socket, request }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(ensureScratchCalled, undefined);
              socket.sendExitSuccess(request.id, { projectId: SCRATCH_PROJECT_ID });
            }),
          );
        }),
        Story.Client.registerBearer(TARGET_HOST, { bearerToken: "target-token" }),
        Story.Client.awaitConnected(TARGET_HOST),
        Story.do("verify readFile SWR, optimisticFile overlay, and openScratch arrival", (state) =>
          Effect.gen(function* () {
            const atomRuntime = yield* makeAtomRuntime(state);
            const registry = yield* Story.atomRegistry();
            const storedProject = Atom.make<EnvironmentProject | null>(null);
            const commands = createProjectEnvironmentAtoms(atomRuntime, {
              projectAtom: (ref: ScopedProjectRef) =>
                ref.environmentId === ENV_ID && ref.projectId === SCRATCH_PROJECT_ID
                  ? storedProject
                  : Atom.make(null),
            });
            const afterScheduledTasks = Effect.callback<void>((resume) => {
              registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
            });

            // 1. readFile SWR reopen: warm cache serves previous contents while revalidating.
            const fooQuery = commands.readFile({
              environmentId: ENV_ID,
              input: { cwd: "/repo", relativePath: "foo" },
            });
            const readFoo = afterScheduledTasks.pipe(
              Effect.andThen(
                AtomRegistry.getResult(registry, fooQuery, { suspendOnWaiting: true }),
              ),
              Effect.map((result) => result.contents),
            );

            const closeFile = registry.mount(fooQuery);
            expect(yield* readFoo).toBe("old");
            expect(fooReads).toBe(1);
            closeFile();
            yield* afterScheduledTasks;

            fileContents.set("foo", "saved elsewhere");
            const closeReopened = registry.mount(fooQuery);
            const warm = registry.get(fooQuery);
            expect(warm._tag).toBe("Success");
            if (warm._tag === "Success") {
              expect(warm.value.contents).toBe("old");
            }
            expect(yield* readFoo).toBe("saved elsewhere");
            expect(fooReads).toBe(2);
            closeReopened();

            // 2. optimisticFile overlay lifecycle with ProjectReadFileError and newer drafts.
            const target = { environmentId: ENV_ID, cwd: "/repo", relativePath: "bar" };
            const barQuery = commands.readFile({
              environmentId: ENV_ID,
              input: { cwd: target.cwd, relativePath: target.relativePath },
            });
            yield* AtomRegistry.mount(registry, barQuery);
            const readBar = () =>
              AtomRegistry.getResult(registry, barQuery, { suspendOnWaiting: true });

            const original = yield* readBar();
            expect(original.contents).toBe("old");

            const overlay = commands.optimisticFile(target);
            yield* AtomRegistry.mount(registry, overlay);
            const saved = { ...original, contents: "saved" };
            registry.set(overlay, { data: saved, saved: true, confirmingQuery: barQuery });

            failReads = true;
            registry.refresh(barQuery);
            expect((yield* Effect.exit(readBar()))._tag).toBe("Failure");
            expect(registry.get(overlay)?.data.contents).toBe("saved");

            failReads = false;
            registry.refresh(barQuery);
            expect(yield* readBar()).toBe(original);
            expect(registry.get(overlay)).toBeNull();

            registry.set(overlay, { data: { ...saved, contents: "newer draft" }, saved: false });
            registry.refresh(barQuery);
            yield* readBar();
            expect(registry.get(overlay)?.data.contents).toBe("newer draft");

            // 3. openScratch suspends until the created project reaches the client store.
            const opening = yield* Effect.forkChild(
              Effect.exit(commands.openScratch.run(registry, { environmentId: ENV_ID, input: {} })),
            );
            yield* Deferred.await(ensureScratchCalled);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            expect(opening.pollUnsafe()).toBeUndefined();

            registry.set(storedProject, SCRATCH_PROJECT);
            expect(yield* Fiber.join(opening)).toMatchObject({
              _tag: "Success",
              value: SCRATCH_PROJECT,
            });
          }),
        ),
      );
    },
  );
});
