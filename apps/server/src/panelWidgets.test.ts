import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, type PanelWidgetDataEvent, ProjectId } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "./config.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as PanelWidgets from "./panelWidgets.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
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
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectStore.layer,
      WorkspaceEntries.layer,
      OrchestrationEventStore.layer,
      FeatureFlags.layerTest({ panelWidgets: true }),
    ),
  ),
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

/** Changes the project as `ProjectService.update` does: stored, then announced. */
const updateProject = Effect.fn("updateProject")(function* (
  projectId: ProjectId,
  change: { readonly title?: string; readonly workspaceRoot?: string },
) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const at = "2026-01-02T00:00:00.000Z";
  const event = yield* events.appendProjectEvent({
    eventId: EventId.make(`update:${projectId}:${Object.keys(change).join()}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.meta-updated",
    payload: { projectId, updatedAt: at, ...change },
  });
  yield* (yield* ProjectStore.ProjectStoreV2).apply(event);
  yield* events.publishCommitted([event]);
});

const page = { id: "build", title: "Build", html: "<p></p>" };
const following = (path: string) => ({ ...page, refresh: { type: "file", path } }) as const;

interface Replacements {
  readonly enabled?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly watch?: FileSystem.FileSystem["watch"];
  readonly readFile?: WorkspaceFileSystem.WorkspaceFileSystem["Service"]["readFile"];
}

/** A service of its own, with parts of the host replaced. */
const serviceWith = Effect.fn("serviceWith")(function* ({
  enabled = true,
  platform,
  watch,
  readFile,
}: Replacements) {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const host = Layer.mergeAll(
    FeatureFlags.layerTest({ panelWidgets: enabled }),
    Layer.succeed(HostProcess.Platform, platform ?? (yield* HostProcess.Platform)),
    Layer.succeed(FileSystem.FileSystem, { ...fs, watch: watch ?? fs.watch }),
    Layer.succeed(WorkspaceFileSystem.WorkspaceFileSystem, {
      ...files,
      readFile: readFile ?? files.readFile,
    }),
  );
  const context = yield* Layer.build(Layer.fresh(PanelWidgets.layer).pipe(Layer.provide(host)));
  return yield* PanelWidgets.PanelWidgetService.pipe(Effect.provideContext(context));
});

/** The widget's events, what each read of its file came to, and the folders it watches. */
const follow = Effect.fn("follow")(function* (
  projectId: ProjectId,
  replacements: Replacements = {},
) {
  const { watch } = yield* FileSystem.FileSystem;
  const { readFile } = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const reads = yield* Queue.unbounded<string>();
  const unwatched = yield* Queue.unbounded<string>();
  const watched: Array<string> = [];
  const events = yield* Queue.unbounded<PanelWidgetDataEvent>();
  const widgets = yield* serviceWith({
    ...replacements,
    readFile: (input) =>
      (replacements.readFile ?? readFile)(input).pipe(
        Effect.tap((file) => Queue.offer(reads, file.contents)),
        Effect.tapError((error) => Queue.offer(reads, error._tag)),
      ),
    watch: (folder, options) =>
      Stream.suspend(() => {
        watched.push(folder);
        return (replacements.watch ?? watch)(folder, options);
      }).pipe(Stream.ensuring(Queue.offer(unwatched, folder))),
  });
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
    watched,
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

  it.effect("refuses every use while the feature flag is off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, projectId } = yield* makeProject;
      const widgets = yield* PanelWidgets.PanelWidgetService;
      const target = { projectId, id: page.id };
      yield* fs.writeFileString(path.join(root, "status.json"), "1");
      yield* widgets.set({ ...following("status.json"), projectId });

      const off = yield* serviceWith({ enabled: false });
      const refusals = yield* Effect.all([
        Effect.flip(off.list(projectId)),
        Effect.flip(Stream.runHead(off.subscribeList(projectId))),
        Effect.flip(Stream.runHead(off.subscribeData(target))),
        Effect.flip(off.set({ ...page, projectId })),
        Effect.flip(off.delete(target)),
      ]);
      for (const { message } of refusals) assert.match(message, /turned off/);
      assert.lengthOf((yield* widgets.list(projectId)).widgets, 1);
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
      yield* fs.symlink(path.join(outside.root, "later.json"), path.join(root, "later.json"));
      yield* fs.symlink("data/later.json", path.join(root, "inside-later.json"));

      for (const escape of [
        secret,
        `../${path.basename(outside.root)}/secret.json`,
        "data/../../secret.json",
        "~/secret.json",
        "link.json",
        "folder/secret.json",
        "folder/missing.json",
        "later.json",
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
      const linked = yield* widgets.set({ ...following("inside-later.json"), projectId });
      assert.strictEqual(linked.waiting, "inside-later.json does not exist yet.");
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
        const { widgets, next, awaitRead, awaitUnwatched, watched } = yield* follow(projectId);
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
          [...new Set(watched)].sort(),
          [root, path.dirname(first), path.dirname(second)].sort(),
        );
      }),
  );

  it.effect("follows the file in the project's new folder once the project moves", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, projectId } = yield* makeProject;
      const moved = yield* makeProject;
      const { widgets, next, awaitUnwatched, watched } = yield* follow(projectId);
      const data = (n: number) => ({ _tag: "data", json: String(n) }) as const;
      const write = (folder: string, n: number) =>
        fs.writeFileString(path.join(folder, "status.json"), String(n));
      yield* write(root, 1);
      yield* write(moved.root, 3);
      yield* widgets.set({ ...following("status.json"), projectId });
      assert.deepStrictEqual(yield* next, data(1));

      yield* updateProject(projectId, { title: "Renamed" });
      yield* write(root, 2);
      assert.deepStrictEqual(yield* next, data(2));
      assert.deepStrictEqual(watched, [root]);

      yield* updateProject(projectId, { workspaceRoot: moved.root });
      assert.deepStrictEqual(yield* next, data(3));
      yield* awaitUnwatched(root);
      yield* write(root, 9);
      yield* write(moved.root, 4);
      assert.deepStrictEqual(yield* next, data(4));
    }),
  );

  it.effect("notices a file that Windows reports in another case", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, projectId } = yield* makeProject;
      const file = path.join(root, "status.json");
      const { widgets, next, awaitRead } = yield* follow(projectId, {
        platform: "win32",
        watch: (folder, options) =>
          fs.watch(folder, options).pipe(
            Stream.map((event) => ({
              ...event,
              path: path.join(folder, path.basename(event.path).toUpperCase()),
            })),
          ),
      });
      yield* fs.writeFileString(file, "0");
      yield* widgets.set({ ...following("status.json"), projectId });
      // Accepting the widget, opening it and arming its watch read once each. Then only events do.
      yield* Effect.repeat(awaitRead("0"), { times: 2 });
      assert.deepStrictEqual(yield* next, { _tag: "data", json: "0" });

      yield* fs.writeFileString(file, "1");
      assert.deepStrictEqual(yield* next, { _tag: "data", json: "1" });
    }),
  );
});

// Frozen time shows that a burst is waited out: nothing is read until the clock moves.
it.layer(layer)("PanelWidgetService bursts", (it) => {
  // Real files take real time, so a clock moved by hand must not run out their read timeout.
  const readRealFile = Effect.gen(function* () {
    const { readFile } = yield* WorkspaceFileSystem.WorkspaceFileSystem;
    const readLive: typeof readFile = (input) => TestClock.withLive(readFile(input));
    return readLive;
  });

  it.effect("sends only the end of a burst of writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, projectId } = yield* makeProject;
      const { widgets, next } = yield* follow(projectId, { readFile: yield* readRealFile });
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

  // Stands in for the codes Windows gives while a virus scanner holds a file just renamed into place.
  const readOutcome = (
    outcome: string,
    { cwd: workspaceRoot, relativePath }: { readonly cwd: string; readonly relativePath: string },
  ): ReturnType<WorkspaceFileSystem.WorkspaceFileSystem["Service"]["readFile"]> => {
    const file = { relativePath, truncated: false };
    const at = { workspaceRoot, relativePath, resolvedPath: relativePath };
    switch (outcome) {
      case "ok":
        return Effect.succeed({ ...file, contents: "1", byteLength: 1 });
      // The workspace service answers a missing file this way instead of failing.
      case "missing":
        return Effect.succeed({ ...file, contents: "", byteLength: 0, exists: false });
      case "refused":
        return Effect.fail(
          new WorkspaceFileSystem.WorkspaceFilePathEscapeError({
            ...at,
            resolvedWorkspaceRoot: workspaceRoot,
          }),
        );
      default:
        return Effect.fail(
          new WorkspaceFileSystem.WorkspaceFileSystemOperationError({
            ...at,
            operationPath: relativePath,
            operation: "open",
            cause: Object.assign(new Error(outcome), { code: outcome }),
          }),
        );
    }
  };
  const whileClockMoves = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.raceFirst(effect, Effect.forever(TestClock.adjust("75 millis")));

  it.effect("reads again when the file is briefly busy or missing, and soon gives up", () =>
    Effect.gen(function* () {
      const busy = "status.json cannot be read.";
      const missing = "status.json does not exist yet.";
      const outside = /outside the project/;
      for (const [outcomes, result, expectedReads] of [
        [["EBUSY", "ok"], undefined, 2],
        [["EPERM", "ok"], undefined, 2],
        [["ENOENT", "ok"], undefined, 2],
        [["ESTALE", "ok"], undefined, 2],
        [["missing", "ok"], undefined, 2],
        [["missing", "EBUSY", "ok"], undefined, 3],
        [["EBUSY"], busy, 3],
        [["missing"], missing, 3],
        [["EACCES", "ok"], busy, 1],
        [["refused", "ok"], outside, 1],
        [["EBUSY", "refused", "ok"], outside, 2],
      ] as const) {
        const { projectId } = yield* makeProject;
        let reads = 0;
        const widgets = yield* serviceWith({
          // Each read takes the next outcome, and the last one lasts.
          readFile: (input) =>
            Effect.suspend(() =>
              readOutcome(outcomes[Math.min(reads++, outcomes.length - 1)]!, input),
            ),
        });
        const answer = yield* whileClockMoves(
          Effect.result(widgets.set({ ...following("status.json"), projectId })),
        );
        const saved = (yield* widgets.list(projectId)).widgets.length;
        if (result instanceof RegExp) {
          assert.match(Result.isFailure(answer) ? answer.failure.message : "", result);
          assert.strictEqual(saved, 0);
        } else {
          assert.strictEqual(Result.getOrThrow(answer).waiting, result, outcomes.join());
          assert.strictEqual(saved, 1);
        }
        assert.deepStrictEqual([outcomes, reads], [outcomes, expectedReads]);
      }
    }),
  );

  it.effect("keeps the last good data when a busy file stays busy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const readFile = yield* readRealFile;
      const { root, projectId } = yield* makeProject;
      const file = path.join(root, "status.json");
      let outcome: string | undefined;
      const { widgets, next, awaitRead } = yield* follow(projectId, {
        readFile: (input) =>
          Effect.suspend(() =>
            outcome === undefined ? readFile(input) : readOutcome(outcome, input),
          ),
      });
      yield* fs.writeFileString(file, "1");
      yield* widgets.set({ ...following("status.json"), projectId });
      assert.deepStrictEqual(yield* whileClockMoves(next), { _tag: "data", json: "1" });

      outcome = "EBUSY";
      yield* fs.writeFileString(file, "2");
      yield* whileClockMoves(
        Effect.repeat(awaitRead("WorkspaceFileSystemOperationError"), { times: 2 }),
      );
      outcome = undefined;
      yield* fs.writeFileString(file, "3");
      assert.deepStrictEqual(yield* whileClockMoves(next), { _tag: "data", json: "3" });
    }),
  );
});
