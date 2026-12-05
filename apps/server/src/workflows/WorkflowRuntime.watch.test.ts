import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  watch: () => {
    throw Object.assign(new Error("Watch unavailable"), { code: "EMFILE" });
  },
}));

it.live.each([
  { name: "the workflow folder", linked: false, restore: false },
  { name: "the same workflow folder between probes", linked: false, restore: true },
  ...(symlinksSupported
    ? [{ name: "the target of the workflow folder link", linked: true, restore: false }]
    : []),
])("keeps loading edits after replacing $name without parent watch events", ({ linked, restore }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(root, "workflows");
    const target = linked ? path.join(root, "target") : directory;
    const replacement = path.join(root, "replacement");
    const watches = yield* Queue.unbounded<Queue.Queue<FileSystem.WatchEvent>>();
    if (linked) {
      yield* fs.makeDirectory(target);
      yield* fs.symlink(target, directory);
    }
    const source = (version: number) =>
      `T3.workflow("greet", { version: ${version}, payload: Schema.Struct({}) }, () => Effect.void);`;
    const first = restore ? target : replacement;
    yield* fs.makeDirectory(first);
    yield* fs.writeFileString(path.join(first, "greet.ts"), source(1));
    const identity = yield* fs.stat(first);
    const runtime = yield* WorkflowRuntime.make(
      Effect.succeed(() => Layer.succeed(Workflows.Workflows, Workflows.disabled)),
      directory,
      Effect.succeed(false),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        // The restored folder has the same identity at both probes.
        stat: (entry) =>
          restore && entry === directory ? Effect.succeed(identity) : fs.stat(entry),
        watch: (_, options) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
              options?.onReady?.();
              yield* Queue.offer(watches, events);
              return Stream.fromQueue(events);
            }),
          ),
      }),
    );
    const definitions = Context.get(runtime, WorkflowRuntime.WorkflowDefinitions);
    const workflows = Context.get(runtime, Workflows.Workflows);
    const afterReload = (revision: number) =>
      Workflows.wholeLists(workflows.watch).pipe(
        Stream.filter((snapshot) => (snapshot.definition?.revision ?? 0) > revision),
        Stream.runHead,
      );

    const old = path.join(root, "old");
    const initialWatch = yield* Queue.take(watches);
    const before = (yield* definitions.read).revision;
    yield* fs.rename(target, old);
    if (restore) {
      yield* Queue.offer(initialWatch, { _tag: "Update", path: "greet.ts" });
      yield* afterReload(before);
    }
    yield* fs.rename(restore ? old : replacement, target);
    const replacementWatch = yield* Queue.take(watches);
    yield* afterReload(restore ? before + 1 : before);
    const loaded = yield* definitions.read;
    assert.deepEqual(
      loaded.files.map((file) => file.workflows),
      [["greet@1"]],
    );

    yield* fs.writeFileString(path.join(directory, "greet.ts"), source(2));
    yield* Queue.offer(replacementWatch, { _tag: "Update", path: "greet.ts" });
    yield* afterReload(loaded.revision);
    assert.deepEqual(
      (yield* definitions.read).files.map((file) => file.workflows),
      [["greet@2"]],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
