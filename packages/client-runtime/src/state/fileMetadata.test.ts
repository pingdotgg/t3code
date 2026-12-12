import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  ThreadId,
  AuthFilesystemReadScope,
  EnvironmentAuthorizationError,
  type FilesystemEntryMetadata,
  type FilesystemGetMetadataInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createFileMetadataAtoms } from "./fileMetadata.ts";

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
  return {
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

  it.effect("batches simultaneous missing-path refreshes and stops after resolution", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const h = yield* makeHarness();
      const paths = ["/workspace/missing-a", "/workspace/missing-b", "/workspace/missing-c"];
      const unmounts = paths.map((path) => h.registry.mount(h.atom(path)));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const unmount of unmounts) unmount();
        }),
      );

      expect(
        yield* Effect.forEach(paths, (path) => h.read(path), { concurrency: "unbounded" }),
      ).toEqual([null, null, null]);
      expect(h.batches).toEqual([paths]);

      yield* TestClock.adjust(59_995);
      vi.advanceTimersByTime(60_000);
      expect(
        yield* Effect.forEach(paths, (path) => h.read(path), { concurrency: "unbounded" }),
      ).toEqual([null, null, null]);
      expect(h.batches).toEqual([paths, paths]);

      // Manual refresh mid-interval must still hit the cached miss.
      h.registry.refresh(h.atom(paths[0]!));
      expect(yield* h.read(paths[0]!)).toBeNull();
      expect(h.batches).toEqual([paths, paths]);

      // A newly mounted mid-interval miss must stay cached on the next tick, while previously
      // ticked misses still refresh even if the wall clock lags behind the 60s timer by a few ms.
      const latePath = "/workspace/missing-late";
      yield* TestClock.adjust(55_000);
      unmounts.push(h.registry.mount(h.atom(latePath)));
      expect(yield* h.read(latePath)).toBeNull();
      expect(h.batches).toEqual([paths, paths, [latePath]]);

      h.failure.denied = true;
      yield* TestClock.adjust(4_995);
      vi.advanceTimersByTime(60_000);
      const failures = yield* Effect.forEach(paths, (path) => h.read(path).pipe(Effect.flip), {
        concurrency: "unbounded",
      });
      expect(failures.every(Schema.is(EnvironmentAuthorizationError))).toBe(true);
      expect(yield* h.read(latePath)).toBeNull();
      expect(h.batches).toEqual([paths, paths, [latePath], paths]);

      h.failure.denied = false;
      h.values.set("/workspace/missing-a", { kind: "file", byteLength: 12 });
      h.values.set("/workspace/missing-b", { kind: "directory" });
      h.values.set(latePath, { kind: "file", byteLength: 7 });
      yield* TestClock.adjust(60_000);
      vi.advanceTimersByTime(60_000);
      expect(
        yield* Effect.forEach([...paths, latePath], (path) => h.read(path), {
          concurrency: "unbounded",
        }),
      ).toEqual([
        { kind: "file", byteLength: 12 },
        { kind: "directory" },
        null,
        { kind: "file", byteLength: 7 },
      ]);
      expect(h.batches).toEqual([paths, paths, [latePath], paths, [...paths, latePath]]);

      h.values.set("/workspace/missing-c", { kind: "file", byteLength: 3 });
      yield* TestClock.adjust(60_000);
      vi.advanceTimersByTime(60_000);
      expect(yield* h.read("/workspace/missing-c")).toEqual({ kind: "file", byteLength: 3 });
      expect(h.batches).toEqual([
        paths,
        paths,
        [latePath],
        paths,
        [...paths, latePath],
        ["/workspace/missing-c"],
      ]);

      yield* TestClock.adjust(60_000);
      vi.advanceTimersByTime(60_000);
      yield* Effect.yieldNow;
      expect(h.batches).toHaveLength(6);
      expect(vi.getTimerCount()).toBe(0);
    }),
  );
});
