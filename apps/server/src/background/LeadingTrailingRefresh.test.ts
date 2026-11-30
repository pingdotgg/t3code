import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as LeadingTrailingRefresh from "./LeadingTrailingRefresh.ts";

it.effect("shares a trailing refresh even for arrivals ten seconds apart", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let reads = 0;
    let version = 1;
    const worker = yield* LeadingTrailingRefresh.make(scope, (_key: string) =>
      Effect.gen(function* () {
        const result = version;
        if (++reads === 1) {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }
        return result;
      }),
    );
    const first = yield* worker.request("repo").pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const trailing = yield* worker.enqueue("repo");
    yield* TestClock.adjust("10 seconds");
    version = 2;
    const latest = yield* worker.enqueue("repo");
    expect(latest).toBe(trailing);
    expect(reads).toBe(1);
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(first)).toBe(1);
    expect(yield* Deferred.await(latest)).toBe(2);
    expect(reads).toBe(2);
    version = 3;
    expect(yield* worker.request("repo")).toBe(3);
    expect(reads).toBe(3);
  }),
);

it.effect("requests arriving during the trailing read get another fresh read", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const firstStarted = yield* Deferred.make<void>();
    const firstRelease = yield* Deferred.make<void>();
    const secondStarted = yield* Deferred.make<void>();
    const secondRelease = yield* Deferred.make<void>();
    let reads = 0;
    const worker = yield* LeadingTrailingRefresh.make(scope, (_key: string) =>
      Effect.gen(function* () {
        const read = ++reads;
        if (read === 1) {
          yield* Deferred.succeed(firstStarted, undefined);
          yield* Deferred.await(firstRelease);
        } else if (read === 2) {
          yield* Deferred.succeed(secondStarted, undefined);
          yield* Deferred.await(secondRelease);
        }
        return read;
      }),
    );
    const first = yield* worker.enqueue("repo");
    yield* Deferred.await(firstStarted);
    const second = yield* worker.enqueue("repo");
    yield* Deferred.succeed(firstRelease, undefined);
    yield* Deferred.await(secondStarted);
    const third = yield* worker.enqueue("repo");
    const fourth = yield* worker.enqueue("repo");
    expect(fourth).toBe(third);
    expect(reads).toBe(2);
    yield* Deferred.succeed(secondRelease, undefined);
    expect(yield* Deferred.await(first)).toBe(1);
    expect(yield* Deferred.await(second)).toBe(2);
    expect(yield* Deferred.await(third)).toBe(3);
    expect(reads).toBe(3);
  }),
);

it.effect("keeps different keys independent and survives a failed refresh", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let reads = 0;
    const worker = yield* LeadingTrailingRefresh.make(scope, (key: string) =>
      Effect.gen(function* () {
        if (key === "other") return 42;
        if (++reads === 1) {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
          return yield* Effect.fail("failed");
        }
        return reads;
      }),
    );
    const first = yield* worker.enqueue("repo");
    yield* Deferred.await(entered);
    const trailing = yield* worker.enqueue("repo");
    expect(yield* worker.request("other")).toBe(42);
    yield* Deferred.succeed(release, undefined);
    expect(yield* Deferred.await(first).pipe(Effect.flip)).toBe("failed");
    expect(yield* Deferred.await(trailing)).toBe(2);
  }),
);

it.effect("does not cancel shared work when one caller is interrupted", () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let reads = 0;
    const worker = yield* LeadingTrailingRefresh.make(scope, (_key: string) =>
      Effect.gen(function* () {
        if (++reads === 1) {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        }
        return reads;
      }),
    );
    const first = yield* worker.request("repo").pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    const trailing = yield* worker.enqueue("repo");
    yield* Fiber.interrupt(first);
    yield* Deferred.succeed(release, undefined);
    expect(yield* Deferred.await(trailing)).toBe(2);
  }),
);

it.effect("interrupts requests made after the owning scope closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    let reads = 0;
    const worker = yield* LeadingTrailingRefresh.make(scope, (_key: string) =>
      Effect.sync(() => ++reads),
    );
    yield* Scope.close(scope, Exit.void);
    const first = yield* worker.enqueue("repo");
    const second = yield* worker.enqueue("repo");
    expect(Exit.isFailure(yield* Effect.exit(Deferred.await(first)))).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(Deferred.await(second)))).toBe(true);
    expect(reads).toBe(0);
  }),
);

it.effect("interrupts a request admitted before its worker starts", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    let reads = 0;
    const worker = yield* LeadingTrailingRefresh.make(scope, (_key: string) =>
      Effect.sync(() => ++reads),
    );
    const first = yield* worker.enqueue("repo");
    // The fork is scheduled, but has not run while this fiber is executing.
    expect(reads).toBe(0);
    yield* Scope.close(scope, Exit.void);
    expect(yield* Deferred.isDone(first)).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(Deferred.await(first)))).toBe(true);
    expect(reads).toBe(0);
  }),
);

it.effect("completes pending refreshes when the owning scope shuts down", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const entered = yield* Deferred.make<void>();
    const worker = yield* LeadingTrailingRefresh.make(scope, (_key: string) =>
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const first = yield* worker.enqueue("repo");
    yield* Deferred.await(entered);
    const trailing = yield* worker.enqueue("repo");
    yield* Scope.close(scope, Exit.void);
    expect(Exit.isFailure(yield* Effect.exit(Deferred.await(first)))).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(Deferred.await(trailing)))).toBe(true);
  }),
);
