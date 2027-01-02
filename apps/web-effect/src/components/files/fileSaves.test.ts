import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as TestHost from "effect/ui/testing/TestHost";

import * as FilesApi from "../../services/FilesApi.ts";
import { makePlayApp, PlayServers } from "../../../testkit/PlayApp.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { FileSaves } from "./fileSaves.ts";

const target = { environmentId: LOCAL_ENVIRONMENT_ID, cwd: "/repo", relativePath: "README.md" };

const app = makePlayApp({ primary: { workspace: { files: { "README.md": "# Readme\n" } } } });

const readme = Effect.flatMap(FilesApi.FilesApi, (files) =>
  files.readFile({ cwd: "/repo", relativePath: "README.md" }),
).pipe(Effect.map((file) => file.contents));

it.effect("writes an edit once typing stops, and flushes unsaved edits when it closes", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const saves = Context.get(yield* Layer.buildWithScope(FileSaves.layer, scope), FileSaves);
    const before = yield* readme;

    yield* saves.change(target, "# One\n", "# Readme\n");
    yield* TestClock.adjust("499 millis");
    expect(yield* readme).toBe(before);
    yield* TestClock.adjust("1 millis");
    expect(yield* readme).toBe("# One\n");

    // The tab closes before the debounce ends: the edit is written anyway.
    yield* saves.change(target, "# Two\n", "# One\n");
    yield* Scope.close(scope, Exit.void);
    expect(yield* readme).toBe("# Two\n");
  }).pipe(Effect.provide(app)),
);

it.effect.each([true, false])(
  "retries the newest draft once when the editor closes after an older write settles (succeeded=%s)",
  (olderSucceeded) =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const files = yield* FilesApi.FilesApi;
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
        FileSaves.layer.pipe(Layer.provide(scripted)),
        scope,
      );
      const saves = Context.get(context, FileSaves);

      yield* saves.change(target, "first", "# Readme\n");
      yield* TestClock.adjust("500 millis");
      yield* saves.change(target, "latest", "first");
      yield* saves.flush(target);
      yield* Deferred.succeed(inFlight, olderSucceeded);
      yield* TestHost.settle;
      yield* TestClock.adjust("1 second");

      expect(writes).toEqual(["first", "latest", "latest"]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.provide(app)),
);

it.effect("debounces edits made after a flush instead of writing each one immediately", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const files = yield* FilesApi.FilesApi;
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

    yield* saves.change(target, "first", "# Readme\n");
    yield* TestClock.adjust("500 millis");
    yield* saves.flush(target);
    yield* saves.change(target, "typed after flush", "first");
    yield* Deferred.succeed(inFlight, undefined);
    yield* TestHost.settle;
    yield* TestClock.adjust("0 millis");
    expect(writes).toEqual(["first"]);

    yield* TestClock.adjust("500 millis");
    expect(writes).toEqual(["first", "typed after flush"]);
    yield* Scope.close(scope, Exit.void);
  }).pipe(Effect.provide(app)),
);

it.effect(
  "an agent's change on disk holds the edits until they are saved over it or dropped, as apps/web (#62524)",
  () =>
    Effect.gen(function* () {
      const disk = (yield* PlayServers).primary.workspace;
      const scope = yield* Scope.make();
      const saves = Context.get(yield* Layer.buildWithScope(FileSaves.layer, scope), FileSaves);
      const status = saves.status(target).pipe(
        Stream.runHead,
        Effect.map((head) => Option.getOrNull(head)),
      );

      yield* saves.change(target, "mine 1", "# Readme\n");
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      expect(disk.files["README.md"]).toBe("mine 1");

      disk.files["README.md"] = "agent";
      yield* saves.change(target, "mine 2", "mine 1");
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      expect(yield* status).toMatchObject({ pending: true, changedOnDisk: true, error: null });
      // Typing on does not write over the agent's text.
      yield* saves.change(target, "mine 3", "mine 2");
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      expect(disk.files["README.md"]).toBe("agent");

      yield* saves.saveOver(target);
      yield* TestHost.settle;
      expect(disk.files["README.md"]).toBe("mine 3");
      expect(yield* status).toMatchObject({ pending: false, changedOnDisk: false });

      // Dropping the edits leaves the agent's text, and closing writes nothing.
      disk.files["README.md"] = "agent again";
      yield* saves.change(target, "mine 4", "mine 3");
      yield* TestClock.adjust("500 millis");
      yield* TestHost.settle;
      yield* saves.discard(target);
      yield* Scope.close(scope, Exit.void);
      expect(disk.files["README.md"]).toBe("agent again");
    }).pipe(Effect.provide(app)),
);
