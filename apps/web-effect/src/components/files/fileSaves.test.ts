import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as FilesApi from "../../services/FilesApi.ts";
import { layerMemory } from "../../services/FilesApi.test-fixtures.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { FileSaves } from "./fileSaves.ts";

const target = { environmentId: LOCAL_ENVIRONMENT_ID, cwd: "/repo", relativePath: "README.md" };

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

it.effect.each([true, false])(
  "retries the newest draft once when the editor closes after an older write settles (succeeded=%s)",
  (olderSucceeded) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const memory = yield* Layer.buildWithScope(layerMemory, scope);
      const files = Context.get(memory, FilesApi.FilesApi);
      const inFlight = yield* Deferred.make<boolean>();
      const writes: Array<string> = [];
      const failure = new FilesApi.FilesRequestError({
        operation: "writeFile",
        target: "README.md",
        cause: new Error("write failed"),
      });
      const scripted = Layer.succeed(FilesApi.FilesApi, {
        ...files,
        writeFile: (input) =>
          Effect.gen(function* () {
            writes.push(input.contents);
            const succeeded =
              writes.length === 1 ? yield* Deferred.await(inFlight) : writes.length > 2;
            if (!succeeded) return yield* failure;
            yield* files.writeFile(input);
          }),
      });
      const context = yield* Layer.buildWithScope(
        Layer.provideMerge(FileSaves.layer, scripted),
        scope,
      );
      const saves = Context.get(context, FileSaves);

      yield* saves.change(target, "first");
      yield* TestClock.adjust("500 millis");
      yield* saves.change(target, "latest");
      yield* saves.flush(target);
      yield* Deferred.succeed(inFlight, olderSucceeded);
      yield* TestClock.adjust("1 second");

      expect(writes).toEqual(["first", "latest", "latest"]);
      yield* Scope.close(scope, Exit.void);
    }),
);

it.effect("debounces edits made after a flush instead of writing each one immediately", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const memory = yield* Layer.buildWithScope(layerMemory, scope);
    const files = Context.get(memory, FilesApi.FilesApi);
    const inFlight = yield* Deferred.make<void>();
    const writes: Array<string> = [];
    const scripted = Layer.succeed(FilesApi.FilesApi, {
      ...files,
      writeFile: (input) =>
        Effect.gen(function* () {
          writes.push(input.contents);
          if (writes.length === 1) yield* Deferred.await(inFlight);
          yield* files.writeFile(input);
        }),
    });
    const context = yield* Layer.buildWithScope(
      Layer.provideMerge(FileSaves.layer, scripted),
      scope,
    );
    const saves = Context.get(context, FileSaves);

    yield* saves.change(target, "first");
    yield* TestClock.adjust("500 millis");
    yield* saves.flush(target);
    yield* saves.change(target, "typed after flush");
    yield* Deferred.succeed(inFlight, undefined);
    yield* TestClock.adjust("0 millis");
    expect(writes).toEqual(["first"]);

    yield* TestClock.adjust("500 millis");
    expect(writes).toEqual(["first", "typed after flush"]);
    yield* Scope.close(scope, Exit.void);
  }),
);
