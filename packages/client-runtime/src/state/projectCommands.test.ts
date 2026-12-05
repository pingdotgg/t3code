import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemWriteScope,
  EnvironmentId,
  ProjectId,
  ProjectReadFileError,
  ProjectReadFileResult,
  type AuthSessionState,
  type ScopedProjectRef,
  WS_METHODS,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";
import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentProject } from "./models.ts";
import { createProjectEnvironmentAtoms } from "./projectCommands.ts";
const decodeReadFileResult = Schema.decodeUnknownSync(ProjectReadFileResult);
const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);
const PROJECT_ID = ProjectId.make("scratch");
const PROJECT = {
  id: PROJECT_ID,
  environmentId: ENVIRONMENT_ID,
  workspaceRoot: "/scratch",
} as EnvironmentProject;

const makeHarness = Effect.fn("TestProjectCommands.makeHarness")(function* () {
  const metadataRequests: string[][] = [];
  const readInputs: Array<{ readonly ifRevision?: string | null | undefined }> = [];
  const file = { byteLength: 5 };
  const readResponse = {
    wait: Effect.void as Effect.Effect<void, ProjectReadFileError>,
    missing: false,
    contents: "old",
    revision: undefined as string | undefined,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session: yield* SubscriptionRef.make(
      Option.some({
        client: {
          [WS_METHODS.projectsEnsureScratch]: () => Effect.succeed({ projectId: PROJECT_ID }),
          [WS_METHODS.projectsReadFile]: (input: { readonly ifRevision?: string | null }) =>
            Effect.gen(function* () {
              readInputs.push({ ifRevision: input.ifRevision });
              const byteLength = file.byteLength;
              yield* readResponse.wait;
              if (
                readResponse.revision !== undefined &&
                input.ifRevision === readResponse.revision
              ) {
                return { unchanged: true as const, revision: readResponse.revision };
              }
              const result = decodeReadFileResult(
                readResponse.missing
                  ? {
                      relativePath: "foo",
                      byteLength: 0,
                      contents: "",
                      truncated: false,
                      exists: false,
                    }
                  : {
                      relativePath: "foo",
                      byteLength,
                      contents: readResponse.contents,
                      truncated: false,
                    },
              );
              return readResponse.revision === undefined
                ? result
                : { ...result, revision: readResponse.revision };
            }),
          [WS_METHODS.projectsWriteFile]: () =>
            Effect.sync(() => {
              file.byteLength = 10;
              return { relativePath: "foo" };
            }),
          [WS_METHODS.filesystemGetMetadata]: (input: { paths: string[] }) =>
            Effect.sync(() => {
              metadataRequests.push(input.paths);
              return {
                entries: input.paths.map(() =>
                  readResponse.missing
                    ? null
                    : { kind: "file" as const, byteLength: file.byteLength },
                ),
              };
            }),
        },
      } as unknown as RpcSession),
    ),
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
        run: (_environmentId, effect) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        followStream: (_environmentId, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );
  const storedProject = Atom.make<EnvironmentProject | null>(null);
  const commands = createProjectEnvironmentAtoms(runtime, {
    projectAtom: (ref: ScopedProjectRef) =>
      ref.environmentId === ENVIRONMENT_ID && ref.projectId === PROJECT_ID
        ? storedProject
        : Atom.make(null),
  });
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  registry.set(
    sessions(ENVIRONMENT_ID),
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthFilesystemWriteScope],
      permissions: [AuthFilesystemWriteScope],
    }),
  );
  const openScratch = Effect.exit(
    commands.openScratch.run(registry, { environmentId: ENVIRONMENT_ID, input: {} }),
  );
  return {
    registry,
    storedProject,
    openScratch,
    commands,
    metadataRequests,
    readInputs,
    readResponse,
  };
});

describe("readFile", () => {
  it.effect("reads the file afresh when it is reopened after another client changed it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const query = h.commands.readFile({
        environmentId: ENVIRONMENT_ID,
        input: { cwd: "/repo", relativePath: "foo" },
      });
      // Stale-while-revalidate refreshes from a task on the registry scheduler;
      // queue behind it so the read sees the revalidation instead of racing it.
      const afterScheduledTasks = Effect.callback<void>((resume) => {
        h.registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
      });
      const readContents = afterScheduledTasks.pipe(
        Effect.andThen(AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true })),
        Effect.map((result) => result.contents),
      );

      const closeFile = h.registry.mount(query);
      expect(yield* readContents).toBe("old");
      closeFile();
      yield* afterScheduledTasks;

      // Saved on another device; this client did not write it.
      h.readResponse.contents = "saved elsewhere";
      h.registry.mount(query);
      expect(yield* readContents).toBe("saved elsewhere");
    }),
  );
});

describe("writeFile metadata", () => {
  it.effect("retires a saved overlay after an equal read succeeds, preserving newer drafts", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "foo" };
      const query = h.commands.readFile({
        environmentId: ENVIRONMENT_ID,
        input: { cwd: target.cwd, relativePath: target.relativePath },
      });
      h.registry.mount(query);
      const read = () => AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true });
      const original = yield* read();
      const overlay = h.commands.optimisticFile(target);
      h.registry.mount(overlay);
      const saved = { ...original, contents: "saved" };
      h.registry.set(overlay, { data: saved, saved: true, confirmingQuery: query });
      h.readResponse.wait = Effect.fail(
        new ProjectReadFileError({
          cwd: "/repo",
          relativePath: "foo",
          failure: "operation_failed",
        }),
      );
      h.registry.refresh(query);
      yield* Effect.exit(read());
      expect(h.registry.get(overlay)?.data.contents).toBe("saved");

      h.readResponse.wait = Effect.void;
      h.registry.refresh(query);
      const refreshed = yield* read();
      // The production query shares equal file values across this failed confirmation.
      expect(refreshed).toBe(original);
      expect(h.registry.get(overlay)).toBeNull();

      h.registry.set(overlay, { data: { ...saved, contents: "newer draft" }, saved: false });
      h.registry.refresh(query);
      yield* read();
      expect(h.registry.get(overlay)?.data.contents).toBe("newer draft");
    }),
  );

  it.effect(
    "reuses the previous file result on an unchanged reply while still confirming saved overlays",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        h.readResponse.revision = "rev-1";
        const target = { environmentId: ENVIRONMENT_ID, cwd: "/repo", relativePath: "foo" };
        const query = h.commands.readFile({
          environmentId: ENVIRONMENT_ID,
          input: { cwd: target.cwd, relativePath: target.relativePath },
        });
        h.registry.mount(query);
        const read = () => AtomRegistry.getResult(h.registry, query, { suspendOnWaiting: true });

        const first = yield* read();
        expect(h.readInputs).toEqual([{ ifRevision: null }]);

        const overlay = h.commands.optimisticFile(target);
        h.registry.mount(overlay);
        h.registry.set(overlay, { data: first, saved: true, confirmingQuery: query });

        h.registry.refresh(query);
        const second = yield* read();
        expect(h.readInputs).toEqual([{ ifRevision: null }, { ifRevision: "rev-1" }]);
        expect(second).toBe(first);
        expect(h.registry.get(overlay)).toBeNull();

        // After the file changes, structural sharing must retain the new revision for later refreshes.
        h.readResponse.contents = "new";
        h.readResponse.revision = "rev-2";
        h.registry.refresh(query);
        const third = yield* read();
        expect(third.contents).toBe("new");

        h.registry.refresh(query);
        const fourth = yield* read();
        expect(h.readInputs).toEqual([
          { ifRevision: null },
          { ifRevision: "rev-1" },
          { ifRevision: "rev-1" },
          { ifRevision: "rev-2" },
        ]);
        expect(fourth).toBe(third);
      }),
  );
});

describe("openScratch", () => {
  it.effect("resolves once the created project reaches the client store", () =>
    Effect.gen(function* () {
      const { registry, storedProject, openScratch } = yield* makeHarness();
      const opening = yield* Effect.forkChild(openScratch);
      yield* Effect.yieldNow;
      registry.set(storedProject, PROJECT);
      const result = yield* Fiber.join(opening);
      expect(result).toMatchObject({ _tag: "Success", value: PROJECT });
    }),
  );
});
