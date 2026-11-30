import * as NodeServices from "@effect/platform-node/NodeServices";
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

const parent = vi.hoisted(() => ({
  directory: "",
  notify: (_name: string) => {},
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (...args: Parameters<typeof fs.watch>) => {
      if (args[0] !== parent.directory) return fs.watch(...args);
      const listener = args[1] as (event: string, name: string) => void;
      parent.notify = (name) => listener("rename", name);
      return { on: () => undefined, close: () => undefined };
    },
  };
});

it.live("keeps loading edits after the workflow folder is replaced", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(root, "workflows");
    const replacement = path.join(root, "replacement");
    const watches = yield* Queue.unbounded<Queue.Queue<FileSystem.WatchEvent>>();
    parent.directory = root;
    const source = (version: number) =>
      `T3.workflow("greet", { version: ${version}, payload: Schema.Struct({}) }, () => Effect.void);`;
    yield* fs.makeDirectory(replacement);
    yield* fs.writeFileString(path.join(replacement, "greet.ts"), source(1));
    const runtime = yield* WorkflowRuntime.make(
      Effect.succeed(() => Layer.succeed(Workflows.Workflows, Workflows.disabled)),
      directory,
      Effect.succeed(false),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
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

    yield* Queue.take(watches);
    yield* fs.rename(directory, path.join(root, "old"));
    yield* fs.rename(replacement, directory);
    parent.notify(path.basename(directory));
    const replacementWatch = yield* Queue.take(watches);
    yield* afterReload(0);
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
