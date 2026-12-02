import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { watchDirectoryPath } from "./watchDirectoryReplacements.ts";

// Watches under this root open but report only what a test sends, as a macOS watch can stay
// silent before it is armed. Their paths resolve to themselves unless linked or missing.
const silent = vi.hoisted(() => ({
  root: "/silent-watch",
  owns(path: unknown): path is string {
    return (
      typeof path === "string" &&
      (path === this.root || path.startsWith(`${this.root}/`) || path.startsWith(`${this.root}\\`))
    );
  },
  links: new Map<string, string>(),
  missing: new Set<string>(),
  listeners: new Map<string, (event: string, filename: string | null) => void>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    const [path, listener] = args;
    if (!silent.owns(path)) return actual.watch(...args);
    const report = listener as (event: string, filename: string | null) => void;
    silent.listeners.set(path, report);
    return {
      on: () => undefined,
      close: () => silent.listeners.get(path) === report && silent.listeners.delete(path),
    };
  };
  const native = (...args: Parameters<typeof actual.realpath.native>) => {
    const [path, callback] = args;
    if (!silent.owns(path)) return actual.realpath.native(...args);
    if (silent.missing.has(path)) {
      return callback(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }), "");
    }
    return callback(null, silent.links.get(path) ?? path);
  };
  return { ...actual, watch, realpath: Object.assign(actual.realpath.bind(undefined), { native }) };
});

it.effect.each(["linked", "plain"] as const)(
  "backs off stopped watches for an unchanged %s directory",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "owner", "first", "themes");
      const second = path.join(base, "owner", "second", "themes");
      yield* fs.makeDirectory(first, { recursive: true });
      yield* fs.makeDirectory(second, { recursive: true });
      if (kind === "linked" && !symlinksSupported) return;
      yield* kind === "linked" ? fs.symlink(first, entry) : fs.makeDirectory(entry);
      silent.root = base;
      silent.links.clear();
      silent.missing.clear();
      if (kind === "linked") silent.links.set(entry, first);
      const firstIdentity = yield* fs.stat(first);
      const secondIdentity = yield* fs.stat(second);
      let identity = firstIdentity;
      const events = yield* Queue.unbounded<"probe" | "refresh">();

      // An ended child emits a final refresh, as it does when registration fails.
      yield* watchDirectoryPath(entry, Stream.succeed(undefined), Effect.succeed(false)).pipe(
        Stream.runForEach(() => Queue.offer(events, "refresh")),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            stat: (file) =>
              file === entry
                ? Queue.offer(events, "probe").pipe(Effect.map(() => identity))
                : fs.stat(file),
          }),
        ),
        Effect.forkScoped,
      );
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);

      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.take(events), "probe");
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);

      identity = secondIdentity;
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!symlinksSupported)(
  "rebuilds when a probe sees a tree other than the one the watches were acquired on",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "owner", "targets", "first");
      const second = path.join(base, "owner", "targets", "second");
      yield* fs.makeDirectory(first, { recursive: true });
      yield* fs.makeDirectory(second, { recursive: true });
      yield* fs.symlink(first, entry);
      silent.root = base;
      silent.links.clear();
      silent.missing.clear();
      silent.links.set(entry, first);
      const a = yield* fs.stat(first);
      const b = yield* fs.stat(second);
      // Probe A, acquire A, probe B, swap back and acquire A, then B returns for the next probe.
      const identities = [a, a, b, a, b, b];
      const refreshes = yield* Queue.unbounded<void>();

      yield* watchDirectoryPath(
        entry,
        Stream.concat(Stream.succeed(undefined), Stream.never),
        Effect.succeed(false),
      ).pipe(
        Stream.runForEach(() => Queue.offer(refreshes, undefined)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            stat: (file) =>
              file === entry ? Effect.sync(() => identities.shift() ?? b) : fs.stat(file),
          }),
        ),
        Effect.forkScoped,
      );
      yield* Queue.take(refreshes);
      yield* TestClock.adjust("1 second");
      yield* Queue.take(refreshes);
      yield* TestClock.adjust("1 second");
      yield* Queue.take(refreshes);
      assert.deepEqual(identities, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(!symlinksSupported)(
  "waits for the new watch before forwarding events for a directory turned into a link",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "themes");
      const target = path.join(base, "owner", "shared", "themes");
      yield* fs.makeDirectory(entry);
      yield* fs.makeDirectory(target, { recursive: true });
      silent.root = base;
      silent.links.clear();
      silent.missing.clear();
      const changes = yield* Queue.unbounded<void>();
      const checks = yield* Queue.unbounded<void>();
      const sources = yield* Queue.unbounded<Queue.Queue<void>>();

      const child = Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<void>();
          yield* Queue.offer(sources, events);
          return Stream.fromQueue(events);
        }),
      );
      yield* watchDirectoryPath(entry, child, Effect.succeed(false)).pipe(
        Stream.runForEach(() => Queue.offer(changes, undefined)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            readLink: (file) =>
              fs.readLink(file).pipe(Effect.ensuring(Queue.offer(checks, undefined))),
          }),
        ),
        Effect.forkScoped,
      );
      const original = yield* Queue.take(sources);
      yield* Queue.takeAll(checks);
      yield* fs.rename(entry, path.join(base, "original"));
      yield* fs.symlink(target, entry);
      silent.links.set(entry, target);
      yield* Queue.offer(original, undefined);
      const observed = yield* Effect.race(
        Queue.take(checks).pipe(Effect.as("checked")),
        Queue.take(changes).pipe(Effect.as("forwarded")),
      );
      assert.equal(observed, "checked");
      // Drain the check and let the old watch handle the event before the probe changes the path.
      yield* TestClock.adjust("0 millis");
      assert.equal(yield* Queue.size(changes), 0);
      yield* TestClock.adjust("1 second");
      const current = yield* Queue.take(sources);
      yield* Queue.offer(current, undefined);
      yield* Queue.take(changes);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "another directory", folder: "elsewhere", linkedStat: "other" },
  { name: "a directory that is gone", folder: "gone", linkedStat: "missing" },
] as const)(
  "follows a directory replaced by a link to $name when its parent watch reports nothing",
  ({ folder, linkedStat }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const plain = yield* fs.stat(yield* fs.makeTempDirectoryScoped());
      const other = yield* fs.stat(yield* fs.makeTempDirectoryScoped());
      silent.root = path.resolve("/silent-watch", folder);
      const entry = path.join(silent.root, "userdata", "themes");
      const target = path.join(silent.root, folder, "themes");
      let linked = false;
      const acquisitions = yield* Queue.unbounded<void>();
      const fail = (method: string, _tag: "InvalidData" | "NotFound") =>
        Effect.fail(
          PlatformError.systemError({
            _tag,
            module: "FileSystem",
            method,
            pathOrDescriptor: entry,
          }),
        );
      silent.links.clear();
      silent.missing.clear();

      yield* watchDirectoryPath(
        entry,
        Stream.fromEffect(Effect.asVoid(Queue.offer(acquisitions, undefined))).pipe(
          Stream.concat(Stream.never),
        ),
        Effect.succeed(false),
      ).pipe(
        Stream.runDrain,
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            // The watcher reuses the effects it builds, so each run reads the fixture afresh.
            readLink: (file) =>
              silent.owns(file)
                ? Effect.suspend(() =>
                    file === entry && linked
                      ? Effect.succeed(target)
                      : fail("readLink", "InvalidData"),
                  )
                : fs.readLink(file),
            stat: (file) =>
              file !== entry
                ? fs.stat(file)
                : Effect.suspend(() =>
                    !linked
                      ? Effect.succeed(plain)
                      : linkedStat === "other"
                        ? Effect.succeed(other)
                        : fail("stat", "NotFound"),
                  ),
          }),
        ),
        Effect.forkScoped,
      );
      yield* Queue.take(acquisitions);

      // Replaced by a link with no parent event: only the next probe can see it.
      linked = true;
      silent.links.set(entry, target);
      if (linkedStat === "missing") silent.missing.add(entry);
      yield* TestClock.adjust("1 second");
      assert.equal(yield* Queue.size(acquisitions), 1);
      yield* Queue.take(acquisitions);

      // The link target's parent is watched now: replacing the target rearms its contents.
      const targetParent = silent.listeners.get(path.dirname(target));
      assert.isDefined(targetParent);
      targetParent("rename", path.basename(target));
      yield* Queue.take(acquisitions);
    }).pipe(Effect.provide(NodeServices.layer)),
);
