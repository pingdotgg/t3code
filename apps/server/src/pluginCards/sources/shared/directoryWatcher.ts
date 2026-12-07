import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface DirectoryWatcher {
  /** Idempotent. A missing directory is skipped and retried on the next call. */
  readonly watch: (dir: string) => Effect.Effect<void>;
  /** Watches for a missing directory to appear and signals once its watch is installed. */
  readonly watchWhenPresent: (dir: string) => Effect.Effect<void>;
  /** One-shot change signal; replaces an earlier wake for the same key. */
  readonly wakeAfter: (key: string, delay: Duration.Input) => Effect.Effect<void>;
  readonly changes: Stream.Stream<void>;
}

const fileName = (path: string) =>
  path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

export const makeDirectoryWatcher = Effect.fn("PluginCards.makeDirectoryWatcher")(
  function* (options: {
    readonly debounce: Duration.Input;
    readonly accept?: (dir: string, fileName: string) => boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* Scope.Scope;
    const signals = yield* PubSub.unbounded<void>();
    const publish = PubSub.publish(signals, undefined).pipe(Effect.asVoid);
    const accept = options.accept ?? (() => true);
    const watched = new Map<string, Deferred.Deferred<boolean>>();
    const waiting = new Map<string, Deferred.Deferred<void>>();
    const wakes = new Map<string, { readonly token: object; readonly fiber: Fiber.Fiber<void> }>();

    const watch = Effect.fn("PluginCards.watchDirectory")(function* (dir: string) {
      if (watched.has(dir)) return;
      const ready = Deferred.makeUnsafe<boolean>();
      watched.set(dir, ready);
      if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false)))) {
        watched.delete(dir);
        Deferred.doneUnsafe(ready, Effect.succeed(false));
        return;
      }
      yield* fs
        .watch(dir, {
          onReady: () => {
            Deferred.doneUnsafe(ready, Effect.succeed(true));
          },
        })
        .pipe(
          Stream.filter((event) => accept(dir, fileName(event.path))),
          Stream.runForEach(() => publish),
          Effect.ignoreCause({ log: true }),
          Effect.ensuring(
            Effect.sync(() => {
              watched.delete(dir);
              Deferred.doneUnsafe(ready, Effect.succeed(false));
            }),
          ),
          Effect.forkIn(scope),
        );
      yield* Deferred.await(ready);
    });

    const isDirectory = (dir: string) =>
      fs.stat(dir).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );

    const waitForChild = Effect.fn("PluginCards.waitForWatchedDirectory")(function* (
      ancestor: string,
      child: string,
      registered: Deferred.Deferred<void>,
    ) {
      const ready = yield* Deferred.make<boolean>();
      const segment = path.basename(child);
      const ancestorName = path.basename(ancestor);
      let ancestorNamed = false;
      const events = yield* fs
        .watch(ancestor, {
          onReady: () => Deferred.doneUnsafe(ready, Effect.succeed(true)),
        })
        .pipe(
          Stream.map((event) => path.basename(event.path)),
          Stream.filter((name) => name === segment || name === ancestorName),
          Stream.tap((name) =>
            Effect.sync(() => {
              if (name === ancestorName) ancestorNamed = true;
            }),
          ),
          Stream.as(undefined),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Deferred.succeed(ready, false)),
          Stream.toQueue({ capacity: 1, strategy: "sliding" }),
        );
      const installed = yield* Deferred.await(ready);
      if (installed) yield* Deferred.succeed(registered, undefined);

      // Check after installation because creation before onReady cannot be in the queue.
      while (!(yield* isDirectory(child))) {
        if (Option.isNone(yield* Queue.take(events).pipe(Effect.option))) return "ended" as const;
        // Removal of the ancestor arrives under its own name, as does a same-named child; either
        // way the caller must re-resolve, because this watch may sit on a dead inode.
        if (ancestorNamed) return "restart" as const;
      }
      return "found" as const;
    });

    const attachIfPresent = Effect.fn("PluginCards.attachWatchedDirectory")(function* (
      dir: string,
    ) {
      if (!(yield* isDirectory(dir))) return "missing" as const;
      yield* watch(dir);
      const ready = watched.get(dir);
      if (ready && (yield* Deferred.await(ready))) return "attached" as const;
      return (yield* isDirectory(dir)) ? "failed" : "missing";
    });

    const watchWhenPresent = Effect.fn("PluginCards.watchDirectoryWhenPresent")(function* (
      dir: string,
    ) {
      if (dir.length === 0 || dir.includes("\0")) return;
      const pending = waiting.get(dir);
      if (pending) return yield* Deferred.await(pending);

      const registered = yield* Deferred.make<void>();
      waiting.set(dir, registered);
      yield* Effect.gen(function* () {
        if ((yield* attachIfPresent(dir)) !== "missing") return;
        while (true) {
          let child = dir;
          let ancestor = path.dirname(child);
          while (!(yield* isDirectory(ancestor))) {
            if (ancestor === child) return;
            child = ancestor;
            ancestor = path.dirname(child);
          }
          if (ancestor === child) return;
          const result = yield* Effect.gen(function* () {
            const outcome = yield* waitForChild(ancestor, child, registered);
            if (outcome === "found") return yield* attachIfPresent(dir);
            if (outcome === "restart") return "missing" as const;
            return (yield* isDirectory(ancestor)) ? "failed" : "missing";
          }).pipe(Effect.scoped);
          if (result === "attached") return yield* publish;
          if (result === "failed") return;
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            waiting.delete(dir);
            Deferred.doneUnsafe(registered, Effect.void);
          }),
        ),
        Effect.forkIn(scope),
      );
      yield* Deferred.await(registered);
    });

    const wakeAfter = Effect.fn("PluginCards.wakeAfter")(function* (
      key: string,
      delay: Duration.Input,
    ) {
      const token = {};
      const fiber = yield* Effect.sleep(delay).pipe(
        Effect.andThen(publish),
        Effect.ensuring(
          Effect.sync(() => {
            if (wakes.get(key)?.token === token) wakes.delete(key);
          }),
        ),
        Effect.forkIn(scope),
      );
      // Swap before any suspension, so two concurrent wakes for one key cannot both survive.
      const previous = wakes.get(key);
      wakes.set(key, { token, fiber });
      if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
    });

    return {
      watch,
      watchWhenPresent,
      wakeAfter,
      changes: Stream.fromPubSub(signals).pipe(Stream.debounce(options.debounce)),
    } satisfies DirectoryWatcher;
  },
);
