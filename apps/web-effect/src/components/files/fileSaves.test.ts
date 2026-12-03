import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as FilesApi from "../../services/FilesApi.ts";
import { layerMemory } from "../../services/FilesApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { FileSaves } from "./fileSaves.ts";

const target = { environmentId: memoryEnvironmentId, cwd: "/repo", relativePath: "README.md" };

const readme = Effect.flatMap(FilesApi.FilesApi, (files) =>
  files.readFile({ cwd: "/repo", relativePath: "README.md" }),
).pipe(Effect.map((file) => file.contents));

it.effect("writes an edit once typing stops, and flushes unsaved edits when it closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(
      Layer.provideMerge(FileSaves.layer, layerMemory),
      scope,
    );
    const saves = Context.get(context, FileSaves);
    const read = Effect.provide(readme, context);
    const before = yield* read;

    yield* saves.change(target, "# One\n");
    yield* TestClock.adjust("499 millis");
    expect(yield* read).toBe(before);
    yield* TestClock.adjust("1 millis");
    expect(yield* read).toBe("# One\n");

    // The tab closes before the debounce ends: the edit is written anyway.
    yield* saves.change(target, "# Two\n");
    yield* Scope.close(scope, Exit.void);
    expect(yield* read).toBe("# Two\n");
  }),
);
