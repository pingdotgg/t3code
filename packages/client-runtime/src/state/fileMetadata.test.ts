import { describe, expect, it } from "@effect/vitest";
import { AuthFilesystemReadScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
} from "@t3tools/contracts/filesystem";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createFileMetadataAtoms } from "./fileMetadata.ts";
import { createMissingInlineCodeFilesAtom } from "./missingInlineCodeFiles.ts";

const ENVIRONMENT_ID = EnvironmentId.make("metadata-environment");
const OTHER_ENVIRONMENT_ID = EnvironmentId.make("metadata-other-environment");

const makeHarness = Effect.fnUntraced(function* () {
  const batches: string[][] = [];
  const values = new Map<string, FilesystemEntryMetadata | null>();
  const failure = { denied: false };
  const response = { wait: Effect.void as Effect.Effect<void> };
  const makeSession = () =>
    ({
      client: {
        [WS_METHODS.filesystemGetMetadata]: (input: FilesystemGetMetadataInput) =>
          Effect.gen(function* () {
            batches.push([...input.paths]);
            if (failure.denied)
              return yield* new EnvironmentAuthorizationError({
                requiredScope: AuthFilesystemReadScope,
                message: "File access is not granted.",
              });
            const entries = input.paths.map((path) => values.get(path) ?? null);
            yield* response.wait;
            return { entries };
          }),
      },
    }) as unknown as RpcSession;
  const session = yield* SubscriptionRef.make(Option.some(makeSession()));
  const state = yield* SubscriptionRef.make({
    ...AVAILABLE_CONNECTION_STATE,
    phase: "connected" as const,
  });
  const supervisor = {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session,
    state,
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const otherSupervisor = {
    ...supervisor,
    target: new BearerConnectionTarget({
      environmentId: OTHER_ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    session: yield* SubscriptionRef.make(Option.some(makeSession())),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const getSupervisor = (environmentId: EnvironmentId) =>
    environmentId === OTHER_ENVIRONMENT_ID ? otherSupervisor : supervisor;
  const environmentRegistry = {
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        getSupervisor(environmentId),
      ),
    followStream: (environmentId, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        getSupervisor(environmentId),
      ),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"];
  const clock = yield* Clock.Clock;
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(Clock.Clock, clock),
    ),
  );
  const atoms = createFileMetadataAtoms(runtime);
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const atom = (path: string, environmentId = ENVIRONMENT_ID, threadId?: ThreadId) =>
    atoms.metadata({ environmentId, input: { path, ...(threadId ? { threadId } : {}) } });
  const read = (path: string, environmentId = ENVIRONMENT_ID, threadId?: ThreadId) =>
    AtomRegistry.getResult(registry, atom(path, environmentId, threadId), {
      suspendOnWaiting: true,
    }).pipe(Effect.tap(() => Effect.yieldNow));
  const seed = (path: string, kind: "file" | "directory") =>
    atoms
      .rememberEntries("/workspace", [{ path, kind }])
      .pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
  const mutationId = Atom.make<string | null>(null).pipe(Atom.keepAlive);
  const missing = createMissingInlineCodeFilesAtom(
    atoms.metadata,
    atoms.createMissingRecheck(() => mutationId),
  );
  return {
    mutationId,
    missing,
    batches,
    values,
    registry,
    atom,
    read,
    seed,
    session,
    makeSession,
    atoms,
    supervisor,
    failure,
    response,
  };
});

describe("file metadata", () => {
  it.effect("keeps batches and cached paths separate across environments", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.seed("known", "directory");
      expect(yield* h.read("/workspace/known", OTHER_ENVIRONMENT_ID)).toBeNull();
      expect(h.batches).toEqual([["/workspace/known"]]);
      yield* Effect.all(
        [h.read("/workspace/new"), h.read("/workspace/new", OTHER_ENVIRONMENT_ID)],
        { concurrency: "unbounded" },
      );
      expect(h.batches.slice(1)).toEqual([["/workspace/new"], ["/workspace/new"]]);
    }),
  );

  it.effect("reports only host paths the environment lacks as missing inline code", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.values.set("/home/me/real.md", { kind: "file", byteLength: 5 });
      const missing = h.missing({
        environmentId: ENVIRONMENT_ID,
        cwd: "/workspace",
        homeDirectory: "/home/me",
        windowsDrivePaths: false,
        // A click searches other folders for `src/a.ts`, so its absence here proves nothing.
        spans: [
          "~/real.md",
          "~/planned.md:12",
          "/tmp/gone.md",
          "src/a.ts",
          "//host/share/a.md",
          "/tmp/notes\\day.md",
          "C:\\repo\\a.ts",
        ],
      });
      h.registry.mount(missing);
      expect([...h.registry.get(missing)]).toEqual([]);
      yield* Effect.forEach(["/home/me/planned.md", "/tmp/gone.md"], (path) => h.read(path));
      expect([...h.registry.get(missing)]).toEqual(["~/planned.md:12", "/tmp/gone.md"]);
      expect(h.batches[0]).toEqual(["/home/me/real.md", "/home/me/planned.md", "/tmp/gone.md"]);

      h.values.set("/tmp/gone.md", { kind: "file", byteLength: 1 });
      yield* h.atoms
        .invalidate("/tmp/gone.md")
        .pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, h.supervisor));
      h.atoms.refreshPath(ENVIRONMENT_ID, "/tmp/gone.md", h.registry);
      yield* h.read("/tmp/gone.md");
      expect([...h.registry.get(missing)]).toEqual(["~/planned.md:12"]);
    }),
  );

  it.effect("links a file the agent creates after naming it", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const threadId = ThreadId.make("thread");
      const message = (spans: ReadonlyArray<string>) =>
        h.missing({
          environmentId: ENVIRONMENT_ID,
          threadId,
          homeDirectory: "/home/me",
          windowsDrivePaths: false,
          spans,
        });
      const settle = (path: string) => h.read(path, ENVIRONMENT_ID, threadId);
      const file = { kind: "file", byteLength: 1 } as const;

      const plan = message(["/tmp/report.md", "/tmp/later.md"]);
      h.registry.mount(plan);
      yield* Effect.all([settle("/tmp/report.md"), settle("/tmp/later.md")]);
      yield* settle("/tmp/later.md");
      expect([...h.registry.get(plan)]).toEqual(["/tmp/report.md", "/tmp/later.md"]);
      const asked = h.batches.length;
      yield* settle("/tmp/report.md");
      expect(h.batches).toHaveLength(asked);

      h.values.set("/tmp/report.md", file);
      h.registry.set(h.mutationId, "write");
      expect([...h.registry.get(plan)]).toEqual(["/tmp/report.md", "/tmp/later.md"]);
      yield* settle("/tmp/report.md");
      expect([...h.registry.get(plan)]).toEqual(["/tmp/later.md"]);
    }),
  );

  it.effect("asks again for a miss an earlier message left behind", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.read("/tmp/report.md");
      h.values.set("/tmp/report.md", { kind: "file", byteLength: 1 });
      const reply = h.missing({
        environmentId: ENVIRONMENT_ID,
        homeDirectory: "/home/me",
        windowsDrivePaths: false,
        spans: ["/tmp/report.md"],
      });
      h.registry.mount(reply);
      yield* h.read("/tmp/report.md");
      expect([...h.registry.get(reply)]).toEqual([]);
    }),
  );

  it.effect("settles a failed batch and can retry after access is granted", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.failure.denied = true;
      const failures = yield* Effect.all(
        [h.read("/workspace/a").pipe(Effect.flip), h.read("/workspace/b").pipe(Effect.flip)],
        { concurrency: "unbounded" },
      );
      expect(failures.every(Schema.is(EnvironmentAuthorizationError))).toBe(true);
      h.failure.denied = false;
      h.values.set("/workspace/a", { kind: "directory" });
      h.registry.refresh(h.atom("/workspace/a"));
      expect(yield* h.read("/workspace/a")).toEqual({ kind: "directory" });
    }),
  );

  it.effect("batches mounted paths and deduplicates repeated chips", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.values.set("/workspace/file", { kind: "file", byteLength: 5 });
      h.values.set("/workspace/folder.ts", { kind: "directory" });
      const results = yield* Effect.all(
        [h.read("/workspace/file"), h.read("/workspace/folder.ts"), h.read("/workspace/file")],
        { concurrency: "unbounded" },
      );
      expect(h.batches).toEqual([["/workspace/file", "/workspace/folder.ts"]]);
      expect(results).toEqual([
        { kind: "file", byteLength: 5 },
        { kind: "directory" },
        { kind: "file", byteLength: 5 },
      ]);
      yield* h.read("/workspace/file");
      expect(h.batches).toHaveLength(1);
    }),
  );

  it.effect("splits large mounts into bounded batches and caches misses", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* Effect.all(
        Array.from({ length: 130 }, (_, i) => h.read(`/workspace/${i}`)),
        { concurrency: "unbounded" },
      );
      expect(h.batches.flat()).toHaveLength(130);
      expect(h.batches.map((batch) => batch.length)).toEqual([64, 64, 2]);
      expect(h.batches.every((batch) => batch.length <= 64)).toBe(true);
      const count = h.batches.length;
      yield* h.read("/workspace/0");
      expect(h.batches).toHaveLength(count);
    }),
  );
});
