import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";
import { makeCodexHistoryWatcher } from "./watchCodexHistory.ts";

it.effect(
  "shares reads, retries failures, stops after the last viewer, and catches up on reopen",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("shared-conversation");
      let reads = 0;
      const watch = yield* makeCodexHistoryWatcher(() =>
        Effect.suspend(() => (++reads === 1 ? Effect.fail("offline") : Effect.void)),
      );
      const first = yield* Scope.make();
      const second = yield* Scope.make();
      yield* watch(threadId).pipe(Scope.provide(first));
      yield* watch(threadId).pipe(Scope.provide(second));
      yield* TestClock.adjust(0);
      expect(reads).toBe(1);
      yield* Scope.close(first, Exit.void);
      yield* TestClock.adjust("15 seconds");
      expect(reads).toBe(2);
      yield* Scope.close(second, Exit.void);
      yield* TestClock.adjust("1 minute");
      expect(reads).toBe(2);
      yield* watch(threadId);
      yield* TestClock.adjust(0);
      expect(reads).toBe(3);
    }),
);
