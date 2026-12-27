import * as NFS from "node:fs";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Paths from "../internal/Paths.ts";
import * as System from "../internal/System.ts";
import { SystemError } from "../RuntimeError.shared.ts";
import {
  DEFAULT_STALE_AFTER_MS,
  electStorageOwner,
  resolvedTargetKey,
  type RegistryEntry,
  type ResolvedTargetMap,
  type Subscriber,
} from "./RegistryTypes.shared.ts";

export class Registry extends Context.Service<
  Registry,
  {
    /**
     * Reads the registry and returns the resolved targets for the given subscribers.
     */
    readonly read: (subscribers: ReadonlyArray<Subscriber>) => Effect.Effect<ResolvedTargetMap>;
    /**
     * Subscribes to changes in the registry for the given subscribers.
     * Returns a stream containing an updated `ResolvedTargetMap` whenever the registry changes.
     */
    readonly subscribe: (
      subscribers: ReadonlyArray<Subscriber>,
    ) => Stream.Stream<ResolvedTargetMap>;
    /**
     * Writes an entry to the registry.
     * The entry is removed when the scope closes.
     */
    readonly write: (entry: RegistryEntry) => Effect.Effect<void, SystemError, Scope.Scope>;
  }
>()("cloudflare-runtime/registry/Registry") {}

/**
 * How often the registry is re-read even without a filesystem event, so an
 * entry whose process died without removing it (an exited `pid`, or no more
 * heartbeats) expires on time. Storage candidates rely on this to hand
 * ownership over.
 */
const REFRESH_INTERVAL = "2 seconds";

/**
 * Effect's Node `FileSystem.stat` uses `{ bigint: true }` and then converts
 * `ino`/`dev` with `Number()`. NTFS file indexes routinely exceed
 * `Number.MAX_SAFE_INTEGER`, so `stat` fails with `BadArgument` on Windows.
 * The registry then treated live files as missing, wiped the in-memory
 * snapshot, and skipped reap. `node:fs.stat` without bigint still returns a
 * `Date` for `mtime`, which is all we need for the staleness check.
 */
const readMtime = (entryPath: string) =>
  Effect.callback<Date | undefined>((resume) => {
    NFS.stat(entryPath, (error, stats) => {
      resume(Effect.succeed(error ? undefined : stats.mtime));
    });
  });

/**
 * Whether process `pid` is still running. Signal 0 only checks it exists;
 * `EPERM` means it exists but belongs to another user.
 */
const isRunning = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  });

export const RegistryLive = Layer.effect(
  Registry,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* Paths.state("alchemy", "registry");
    const heartbeatInterval = yield* System.registryHeartbeat;

    const readEntry = (entry: string) => {
      const entryPath = path.join(directory, entry);
      return Effect.gen(function* () {
        const [mtime, now] = yield* Effect.zip(readMtime(entryPath), DateTime.nowAsDate, {
          concurrent: true,
        });
        if (!mtime) return undefined;
        const stale = mtime.getTime() <= now.getTime() - DEFAULT_STALE_AFTER_MS;
        const content = yield* fs.readFileString(entryPath);
        // Other processes (including older runtimes) may expose a partial
        // write. A parse failure must leave refresh alive, and an entry that
        // never parses is still reaped once stale.
        const value = yield* Effect.try(() => JSON.parse(content) as RegistryEntry).pipe(
          Effect.tapError(() => (stale ? fs.remove(entryPath) : Effect.void)),
        );
        const exited = value.pid !== undefined && !(yield* isRunning(value.pid));
        if (stale || exited) {
          yield* fs.remove(entryPath);
          return undefined;
        }
        return [decodeURIComponent(path.basename(entry, ".json")), value] as const;
      }).pipe(Effect.orElseSucceed(() => undefined));
    };

    const readAll = fs.readDirectory(directory).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries.filter((entry) => entry.endsWith(".json")),
          readEntry,
          {
            concurrency: "unbounded",
          },
        ),
      ),
      Effect.map((entries) =>
        MutableHashMap.make(...entries.filter((entry) => entry !== undefined)),
      ),
    );

    // Seed the registry with the entries that already exist on disk, so that
    // workers registered before this process started are resolvable
    // immediately (the watcher only reports future changes).
    const ref = yield* SubscriptionRef.make(yield* readAll);

    // Serialize disk snapshots and writes so a poll/watch refresh that started
    // before `write` cannot overwrite the eager in-memory update with a stale
    // empty snapshot.
    const updateLock = yield* Semaphore.make(1);
    const refresh = readAll.pipe(
      Effect.flatMap((newValue) => SubscriptionRef.set(ref, newValue)),
      updateLock.withPermits(1),
    );

    // The `fileSystemSupportsWatcher` flag is set to false on Windows and true everywhere else.
    // The flag can be overridden using a ConfigProvider, e.g. for testing.
    // If the watcher is not supported, we fall back to polling every 100ms.
    yield* (
      (yield* System.fileSystemSupportsWatcher)
        ? fs.watch(directory).pipe(
            Stream.map(() => undefined),
            // Trigger one more read once the watcher is running, to cover
            // changes made between the initial snapshot above and the watcher
            // subscription. `mapEffect` runs the reads sequentially, so a
            // watcher-triggered read cannot be overwritten by an older one.
            Stream.merge(Stream.succeed(undefined)),
            Stream.merge(
              Stream.fromEffect(Effect.void).pipe(Stream.repeat(Schedule.spaced(REFRESH_INTERVAL))),
            ),
            Stream.mapEffect(() => refresh),
          )
        : Stream.fromEffect(refresh).pipe(Stream.repeat(Schedule.spaced(100)))
    ).pipe(Stream.runDrain, Effect.forkScoped);

    return Registry.of({
      // Re-read the disk first: an entry another process wrote moments ago
      // (a storage candidate that started first) may not have reached the
      // watcher yet, and the initial push must elect the right owner.
      read: (subscribers) =>
        refresh.pipe(
          Effect.ignore,
          Effect.andThen(SubscriptionRef.get(ref)),
          Effect.map(pickSubscriberServices(subscribers)),
        ),
      subscribe: (subscribers) =>
        SubscriptionRef.changes(ref).pipe(
          Stream.map(pickSubscriberServices(subscribers)),
          Stream.changes,
        ),
      write: (entry) => {
        const entryPath = path.join(directory, `${encodeURIComponent(entry.scriptName)}.json`);
        const serialized = JSON.stringify(entry, null, 2);
        // Publish complete files atomically so other registry processes never
        // observe a truncated entry during creation or replacement.
        const publish = Effect.scoped(
          Effect.gen(function* () {
            const temporaryPath = yield* fs.makeTempFileScoped({
              directory,
              prefix: ".registry-",
              suffix: ".tmp",
            });
            yield* fs.writeFileString(temporaryPath, serialized);
            yield* fs.rename(temporaryPath, entryPath);
          }),
        ).pipe(
          Effect.andThen(
            // Immediately update the in-memory registry so it's available without waiting on IO.
            SubscriptionRef.update(ref, (map) => MutableHashMap.set(map, entry.scriptName, entry)),
          ),
          updateLock.withPermits(1),
        );
        // Refresh the `mtime` so readers don't reap the entry as stale. Timers
        // don't run while the host sleeps, so after a long sleep another
        // process may already have reaped the entry; publish it again rather
        // than letting `utimes` fail with ENOENT. A failed beat is logged and
        // the next one retries, so the entry is never abandoned.
        const heartbeat = DateTime.nowAsDate.pipe(
          Effect.flatMap((now) => fs.utimes(entryPath, now, now)),
          Effect.catchTag("PlatformError", (error) =>
            error.reason._tag === "NotFound" ? publish : Effect.fail(error),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(`Failed to refresh registry entry ${entry.scriptName}`, cause),
          ),
        );
        return publish.pipe(
          // Remove the entry from the filesystem when the scope closes — but
          // only while the file still holds THIS write's content. A
          // replacement instance of the same script re-registers under the
          // same key; a graceful handoff closes the old scope after the new
          // instance has already overwritten the file, and removing it here
          // would unregister the live replacement.
          Effect.tap(() =>
            Effect.addFinalizer(() =>
              fs.readFileString(entryPath).pipe(
                Effect.flatMap((current) =>
                  current === serialized ? fs.remove(entryPath) : Effect.void,
                ),
                Effect.ignore,
                // Drop the entry from memory too, rather than waiting for the
                // watcher or the next poll to notice the file is gone: a
                // storage owner stopping after its replacement started
                // (make-before-break) would otherwise stay elected, and the
                // replacement's storage calls would go to a dead runtime.
                Effect.andThen(
                  SubscriptionRef.update(ref, (map) => {
                    const current = MutableHashMap.get(map, entry.scriptName);
                    // A refresh re-reads entries from disk, so match this
                    // write's content rather than its object identity.
                    return current._tag === "Some" &&
                      JSON.stringify(current.value, null, 2) === serialized
                      ? MutableHashMap.remove(map, entry.scriptName)
                      : map;
                  }),
                ),
                // One step under the lock `publish` and `refresh` hold: a
                // replacement's publish can't land between the check and the
                // removal, and a refresh either sees the file or the drop.
                updateLock.withPermits(1),
              ),
            ),
          ),
          Effect.tap(() =>
            heartbeat.pipe(Effect.delay(heartbeatInterval), Effect.forever, Effect.forkScoped),
          ),
          Effect.mapError((error) =>
            SystemError.make({
              subtag: "RegistryWriteError",
              message: "Failed to write registry entry",
              detail: {
                entry,
              },
              cause: error,
            }),
          ),
        );
      },
    });
  }),
);

const pickSubscriberServices =
  (subscribers: ReadonlyArray<Subscriber>) =>
  (registry: MutableHashMap.MutableHashMap<string, RegistryEntry>) => {
    const resolved: ResolvedTargetMap = {};
    for (const subscriber of subscribers) {
      if (subscriber.kind === "storage-owner") {
        const owner = electStorageOwner(
          [...MutableHashMap.values(registry)].flatMap((entry) =>
            entry.services
              .filter(
                (service): service is RegistryEntry.StorageOwner =>
                  service.kind === "storage-owner" && service.scope === subscriber.scope,
              )
              .map((service) => [entry, service] as const),
          ),
        );
        if (owner) {
          const [entry, service] = owner;
          resolved[resolvedTargetKey(subscriber)] = {
            ...service,
            scriptName: entry.scriptName,
            debugPortAddress: entry.debugPortAddress,
            instanceId: entry.instanceId,
          };
        }
        continue;
      }
      for (const entry of MutableHashMap.values(registry)) {
        const service = extractSubscriberService(subscriber, entry);
        if (service) {
          resolved[resolvedTargetKey(subscriber)] = {
            ...service,
            scriptName: entry.scriptName,
            debugPortAddress: entry.debugPortAddress,
            instanceId: entry.instanceId,
          };
          break;
        }
      }
    }
    return resolved;
  };

const extractSubscriberService = (subscriber: Subscriber, entry: RegistryEntry) => {
  switch (subscriber.kind) {
    case "worker":
      return entry.scriptName === subscriber.scriptName
        ? entry.services.find((service) => service.kind === "worker")
        : undefined;
    case "durable-object":
      return entry.scriptName === subscriber.scriptName
        ? entry.services.find(
            (service) =>
              service.kind === "durable-object" && service.className === subscriber.className,
          )
        : undefined;
    case "queue-consumer":
      return entry.services.find(
        (service) =>
          service.kind === "queue-consumer" && service.queueName === subscriber.queueName,
      );
    case "workflow":
      return entry.scriptName === subscriber.scriptName
        ? entry.services.find(
            (service) =>
              service.kind === "workflow" && service.workflowName === subscriber.workflowName,
          )
        : undefined;
    case "storage-owner":
      // Elected across all entries in `pickSubscriberServices`.
      return undefined;
  }
};
