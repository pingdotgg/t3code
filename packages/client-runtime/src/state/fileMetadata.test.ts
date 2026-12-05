import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  AuthFilesystemReadScope,
  EnvironmentAuthorizationError,
  type FilesystemEntryMetadata,
  type FilesystemGetMetadataInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
const isEnvironmentNotRegistered = Schema.is(EnvironmentRegistry.EnvironmentNotRegisteredError);

const makeHarness = Effect.fnUntraced(function* () {
  const batches: string[][] = [];
  const values = new Map<string, FilesystemEntryMetadata | null>();
  const failure = { denied: false };
  const response = { wait: Effect.void as Effect.Effect<void> };
  const registration = { removed: false };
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
      registration.removed
        ? Effect.fail(new EnvironmentRegistry.EnvironmentNotRegisteredError({ environmentId }))
        : Effect.provideService(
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
  const atom = (path: string, environmentId = ENVIRONMENT_ID) =>
    atoms.metadata({ environmentId, input: { path } });
  const read = (path: string, environmentId = ENVIRONMENT_ID) =>
    AtomRegistry.getResult(registry, atom(path, environmentId), {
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
    registration,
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

  it.effect("keeps hits warm past 60 seconds while misses expire", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.values.set("/workspace/app.ts", { kind: "file", byteLength: 42 });

      expect(yield* h.read("/workspace/app.ts")).toEqual({
        kind: "file",
        byteLength: 42,
      });
      expect(yield* h.read("/workspace/missing.ts")).toBeNull();
      expect(h.batches).toEqual([["/workspace/app.ts"], ["/workspace/missing.ts"]]);

      yield* TestClock.adjust("2 minutes");
      expect(yield* h.read("/workspace/app.ts")).toEqual({
        kind: "file",
        byteLength: 42,
      });
      expect(h.batches).toHaveLength(2);

      h.values.set("/workspace/missing.ts", { kind: "file", byteLength: 9 });
      expect(yield* h.read("/workspace/missing.ts")).toEqual({
        kind: "file",
        byteLength: 9,
      });
      expect(h.batches).toHaveLength(3);
    }),
  );

  it.effect("retries paths invalidated while a batch is in flight", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      h.values.set("/workspace/file.ts", { kind: "file", byteLength: 10 });
      h.response.wait = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
      );

      const fiber = yield* Effect.forkChild(h.read("/workspace/file.ts"));
      yield* Deferred.await(started);
      h.values.set("/workspace/file.ts", { kind: "file", byteLength: 20 });
      yield* h.atoms
        .invalidate("/workspace/file.ts")
        .pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, h.supervisor));
      h.response.wait = Effect.void;
      yield* Deferred.succeed(gate, undefined);

      expect(yield* Fiber.join(fiber)).toEqual({ kind: "file", byteLength: 20 });
      expect(h.batches).toEqual([["/workspace/file.ts"], ["/workspace/file.ts"]]);
    }),
  );

  it.effect("settles reads when the environment is gone before the batch runs", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      h.registration.removed = true;
      const error = yield* h.read("/workspace/a").pipe(Effect.flip);
      expect(isEnvironmentNotRegistered(error)).toBe(true);
      expect(h.batches).toEqual([]);
    }),
  );
});
