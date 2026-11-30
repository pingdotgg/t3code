import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import * as Workflows from "./Workflows.ts";

it.live("keeps loading edits after the workflow folder is replaced", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const directory = path.join(root, "workflows");
    const replacement = path.join(root, "replacement");
    const watching = yield* Deferred.make<void>();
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
        watch: (entry, options) =>
          fs.watch(entry, {
            ...options,
            onReady: () => {
              options?.onReady?.();
              Deferred.doneUnsafe(watching, Exit.void);
            },
          }),
      }),
    );
    const definitions = Context.get(runtime, WorkflowRuntime.WorkflowDefinitions);
    const workflows = Context.get(runtime, Workflows.Workflows);
    const afterReload = (revision: number) =>
      Workflows.wholeLists(workflows.watch).pipe(
        Stream.filter((snapshot) => (snapshot.definition?.revision ?? 0) > revision),
        Stream.runHead,
      );

    yield* Deferred.await(watching);
    yield* fs.rename(directory, path.join(root, "old"));
    yield* fs.rename(replacement, directory);
    yield* afterReload(0);
    const loaded = yield* definitions.read;
    assert.deepEqual(
      loaded.files.map((file) => file.workflows),
      [["greet@1"]],
    );

    yield* fs.writeFileString(path.join(directory, "greet.ts"), source(2));
    yield* afterReload(loaded.revision);
    assert.deepEqual(
      (yield* definitions.read).files.map((file) => file.workflows),
      [["greet@2"]],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
