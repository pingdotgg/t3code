import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, type PanelWidgetDataEvent, ProjectId } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "./config.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as PanelWidgets from "./panelWidgets.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";

const layer = PanelWidgets.layer.pipe(
  Layer.provideMerge(WorkspaceFileSystem.layer),
  Layer.provideMerge(
    Layer.succeed(
      KnownWorkspaces.KnownWorkspaces,
      KnownWorkspaces.KnownWorkspaces.of({
        contains: () => Effect.succeed(true),
        assertContains: () => Effect.void,
      }),
    ),
  ),
  Layer.provideMerge(Layer.merge(ProjectStore.layer, WorkspaceEntries.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-panel-widgets-test-" }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const projectId = ProjectId.make(root);
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-01-01T00:00:00.000Z";
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make(`seed:${root}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  return { root, projectId };
});

const page = { id: "build", title: "Build", html: "<p></p>" };
const following = (path: string) => ({ ...page, refresh: { type: "file", path } }) as const;

/** The widget's events, what each read of its file came to, and the folders it watches. */
const follow = Effect.fn("follow")(function* (projectId: ProjectId) {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const reads = yield* Queue.unbounded<string>();
  const unwatched = yield* Queue.unbounded<string>();
  const everWatched = new Set<string>();
  const events = yield* Queue.unbounded<PanelWidgetDataEvent>();
  const watched = Layer.fresh(PanelWidgets.layer).pipe(
    Layer.provide(
      Layer.succeed(WorkspaceFileSystem.WorkspaceFileSystem, {
        ...files,
        readFile: (input) =>
          files.readFile(input).pipe(
            Effect.tap((file) => Queue.offer(reads, file.contents)),
            Effect.tapError((error) => Queue.offer(reads, error._tag)),
          ),
      }),
    ),
    Layer.provide(
      Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        watch: (folder, options) =>
          Stream.suspend(() => {
            everWatched.add(folder);
            return fs.watch(folder, options);
          }).pipe(Stream.ensuring(Queue.offer(unwatched, folder))),
      }),
    ),
  );
  const widgets = yield* Layer.build(watched).pipe(
    Effect.flatMap((context) =>
      PanelWidgets.PanelWidgetService.pipe(Effect.provideContext(context)),
    ),
  );
  yield* widgets.subscribeData({ projectId, id: page.id }).pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const awaitValue = (queue: Queue.Dequeue<string>, expected: string): Effect.Effect<void> =>
    Queue.take(queue).pipe(
      Effect.flatMap((value) => (value === expected ? Effect.void : awaitValue(queue, expected))),
    );
  return {
    widgets,
    next: Queue.take(events),
    awaitRead: (outcome: string) => awaitValue(reads, outcome),
    awaitUnwatched: (folder: string) => awaitValue(unwatched, folder),
    everWatched,
  };
});

// Real files and their watches need the real clock.
it.layer(layer, { excludeTestServices: true })("PanelWidgetService", (it) => {
  it.effect("keeps one widget per id in each project and streams changes", () =>
    Effect.gen(function* () {
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const { projectId } = yield* makeProject;
      const other = yield* makeProject;
      const lists = yield* Queue.unbounded<ReadonlyArray<string>>();
      yield* widgets.subscribeList(projectId).pipe(
        Stream.runForEach((list) =>
          Queue.offer(
            lists,
            list.widgets.map(({ title }) => title),
          ),
        ),
        Effect.forkScoped,
      );
      assert.deepStrictEqual(yield* Queue.take(lists), []);

      yield* widgets.set({ ...page, projectId });
      assert.deepStrictEqual(yield* Queue.take(lists), ["Build"]);
      yield* widgets.set({ ...page, projectId, title: "Nightly" });
      assert.deepStrictEqual(yield* Queue.take(lists), ["Nightly"]);

      yield* widgets.set({ ...page, projectId: other.projectId });
      yield* widgets.delete({ projectId, id: page.id });
      assert.deepStrictEqual((yield* widgets.list(projectId)).widgets, []);
      assert.lengthOf((yield* widgets.list(other.projectId)).widgets, 1);
      const missing = yield* Effect.flip(widgets.delete({ projectId, id: page.id }));
      assert.match(missing.message, /no panel widget build/);
    }),
  );

  it.effect("stops at ten widgets but still updates one of them", () =>
    Effect.gen(function* () {
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const { projectId } = yield* makeProject;
      yield* Effect.forEach(
        Array.from({ length: 10 }, (_, index) => `w${index}`),
        (id) => widgets.set({ ...page, projectId, id }),
      );
      const full = yield* Effect.flip(widgets.set({ ...page, projectId }));
      assert.match(full.message, /already has 10/);
      yield* widgets.set({ ...page, projectId, id: "w3", title: "Changed" });
    }),
  );

  it.effect.skipIf(!symlinksSupported)("refuses a refresh path that leads out of the project", () =>
    Effect.gen(function* () {
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, projectId } = yield* makeProject;
      const outside = yield* makeProject;
      const secret = path.join(outside.root, "secret.json");
      yield* fs.writeFileString(secret, "{}");
      yield* fs.symlink(secret, path.join(root, "link.json"));
      yield* fs.symlink(outside.root, path.join(root, "folder"));

      for (const escape of [
        secret,
        `../${path.basename(outside.root)}/secret.json`,
        "data/../../secret.json",
        "~/secret.json",
        "link.json",
        "folder/secret.json",
        "folder/missing.json",
      ]) {
        const error = yield* Effect.flip(widgets.set({ ...following(escape), projectId }));
        assert.match(error.message, /outside the project/, escape);
      }
      assert.deepStrictEqual((yield* widgets.list(projectId)).widgets, []);

      const { widget, waiting } = yield* widgets.set({
        ...following(path.join(root, "data", "inside.json")),
        projectId,
      });
      assert.strictEqual(widget.refresh?.path, "data/inside.json");
      assert.strictEqual(waiting, "data/inside.json does not exist yet.");
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "pushes each valid version and keeps the last one through broken states",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, projectId } = yield* makeProject;
        const outside = yield* makeProject;
        const { widgets, next, awaitRead } = yield* follow(projectId);
        const file = path.join(root, "status.json");
        const replace = (json: string) =>
          fs
            .writeFileString(`${file}.tmp`, json)
            .pipe(Effect.andThen(fs.rename(`${file}.tmp`, file)));

        yield* widgets.set({ ...following("status.json"), projectId });
        assert.deepStrictEqual(yield* next, {
          _tag: "waiting",
          problem: "status.json does not exist yet.",
        });
        yield* fs.writeFileString(file, '{"n":1}');
        assert.deepStrictEqual(yield* next, { _tag: "data", json: '{"n":1}' });

        yield* fs.writeFileString(file, '{"n":');
        yield* awaitRead('{"n":');
        yield* replace('{"n":2}');
        assert.deepStrictEqual(yield* next, { _tag: "data", json: '{"n":2}' });

        // A link swapped in after the widget was accepted is refused on the next read.
        const secret = path.join(outside.root, "secret.json");
        yield* fs.writeFileString(secret, '{"secret":true}');
        yield* fs.symlink(secret, `${file}.link`);
        yield* fs.rename(`${file}.link`, file);
        yield* awaitRead("WorkspaceFilePathEscapeError");
        yield* replace('{"n":3}');
        assert.deepStrictEqual(yield* next, { _tag: "data", json: '{"n":3}' });

        // A widget pointed at another file follows that one instead.
        yield* fs.writeFileString(path.join(root, "other.json"), '{"n":4}');
        yield* widgets.set({ ...following("other.json"), projectId });
        assert.deepStrictEqual(yield* next, { _tag: "data", json: '{"n":4}' });
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "follows a link to its target, in any folder of the project but none outside it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, projectId } = yield* makeProject;
        const outside = yield* makeProject;
        const { widgets, next, awaitRead, awaitUnwatched, everWatched } = yield* follow(projectId);
        const link = path.join(root, "status.json");
        const pointAt = (target: string) =>
          fs.symlink(target, `${link}.tmp`).pipe(Effect.andThen(fs.rename(`${link}.tmp`, link)));
        const data = (n: number) => ({ _tag: "data", json: `{"n":${n}}` }) as const;
        const write = (file: string, n: number) => fs.writeFileString(file, data(n).json);
        const first = path.join(root, "first", "actual.json");
        const second = path.join(root, "second", "actual.json");
        const secret = path.join(outside.root, "secret.json");
        yield* fs.makeDirectory(path.dirname(first));
        yield* fs.makeDirectory(path.dirname(second));
        yield* write(first, 1);
        yield* write(second, 3);
        yield* write(secret, 0);

        yield* pointAt("first/actual.json");
        yield* widgets.set({ ...following("status.json"), projectId });
        assert.deepStrictEqual(yield* next, data(1));
        yield* write(first, 2);
        assert.deepStrictEqual(yield* next, data(2));

        yield* pointAt("second/actual.json");
        assert.deepStrictEqual(yield* next, data(3));
        yield* awaitUnwatched(path.dirname(first));
        yield* write(second, 4);
        assert.deepStrictEqual(yield* next, data(4));

        yield* pointAt(secret);
        yield* awaitRead("WorkspaceFilePathEscapeError");
        yield* awaitUnwatched(path.dirname(second));

        yield* write(first, 5);
        yield* pointAt("first/actual.json");
        assert.deepStrictEqual(yield* next, data(5));
        yield* write(first, 6);
        assert.deepStrictEqual(yield* next, data(6));
        yield* widgets.delete({ projectId, id: page.id });
        yield* awaitUnwatched(path.dirname(first));
        assert.deepStrictEqual(
          [...everWatched].sort(),
          [root, path.dirname(first), path.dirname(second)].sort(),
        );
      }),
  );
});

// Frozen time shows that a burst is waited out: nothing is read until the clock moves.
it.layer(layer)("PanelWidgetService bursts", (it) => {
  it.effect("sends only the end of a burst of writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, projectId } = yield* makeProject;
      const { widgets, next } = yield* follow(projectId);
      const file = path.join(root, "status.json");
      const write = (count: number) => fs.writeFileString(file, String(count));
      const data = (count: number) => ({ _tag: "data", json: String(count) }) as const;
      const nextOnceClockMoves = Effect.raceFirst(
        next,
        Effect.forever(TestClock.adjust("200 millis")),
      );
      yield* write(0);
      yield* widgets.set({ ...following("status.json"), projectId });
      assert.deepStrictEqual(yield* next, data(0));
      yield* write(1);
      assert.deepStrictEqual(yield* nextOnceClockMoves, data(1));

      for (let count = 2; count <= 20; count += 1) yield* write(count);
      assert.deepStrictEqual(yield* nextOnceClockMoves, data(20));
    }),
  );
});
