import {
  PANEL_WIDGET_MAX_DATA_BYTES,
  PanelWidget,
  type PanelWidgetDataEvent,
  PanelWidgetError,
  PanelWidgetId,
  type PanelWidgetListResult,
  type PanelWidgetTarget,
  type ProjectId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import { watchDirectoryPath } from "./watchDirectoryReplacements.ts";
import { isWithinRoot } from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";

/** Every widget in a project draws in one tab, so more than this is unusable anyway. */
const MAX_WIDGETS_PER_PROJECT = 10;

/** A save emits several events, and the first can arrive before the content is written. */
const SETTLE_DELAY = "200 millis";

/**
 * Windows can refuse or hide a file for a moment after a rename, as while Defender scans it.
 * ESTALE is a contained read that found the file replaced under it.
 */
const BRIEF_READ_ERRORS = new Set<string | undefined>(["EBUSY", "EPERM", "ENOENT", "ESTALE"]);

export class PanelWidgetService extends Context.Service<
  PanelWidgetService,
  {
    readonly list: (projectId: ProjectId) => Effect.Effect<PanelWidgetListResult, PanelWidgetError>;
    readonly subscribeList: (
      projectId: ProjectId,
    ) => Stream.Stream<PanelWidgetListResult, PanelWidgetError>;
    /** Pushes the JSON in the widget's refresh file, now and after each change to it. */
    readonly subscribeData: (
      target: PanelWidgetTarget,
    ) => Stream.Stream<PanelWidgetDataEvent, PanelWidgetError>;
    /**
     * Creates the widget or replaces the one with its id. `waiting` says why its refresh file
     * cannot be shown yet; a path that leads out of the project is refused instead.
     */
    readonly set: (
      input: { readonly projectId: ProjectId } & Omit<PanelWidget, "updatedAt">,
    ) => Effect.Effect<
      { readonly widget: PanelWidget; readonly waiting?: string },
      PanelWidgetError
    >;
    readonly delete: (
      target: PanelWidgetTarget,
    ) => Effect.Effect<PanelWidgetTarget, PanelWidgetError>;
  }
>()("t3/panelWidgets/PanelWidgetService") {}

const Row = Schema.Struct({
  id: PanelWidgetId,
  title: Schema.String,
  html: Schema.String,
  refreshPath: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const toWidget = ({ refreshPath, ...row }: typeof Row.Type): PanelWidget => ({
  ...row,
  ...(refreshPath === null ? {} : { refresh: { type: "file", path: refreshPath } }),
});

const fail = (message: string, cause?: unknown) =>
  new PanelWidgetError({ message, ...(cause === undefined ? {} : { cause }) });

const outsideProject = (path: string, root: string) =>
  fail(
    `The refresh path ${path} is outside the project. Use a file under ${root}; a worktree is not part of it.`,
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const workspaceFiles = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  // Every change re-reads the list, so slow subscribers need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const list = Effect.fn("PanelWidgetService.list")(function* (projectId: ProjectId) {
    const rows = yield* sql`
      SELECT widget_id AS "id", title, html, refresh_path AS "refreshPath", updated_at AS "updatedAt"
      FROM panel_widgets
      WHERE project_id = ${projectId}
      ORDER BY created_at, widget_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("Could not read panel widgets.", cause)),
    );
    const widgets = yield* decodeRows(rows).pipe(
      Effect.mapError((cause) => fail("Stored panel widgets are unreadable.", cause)),
    );
    return { widgets: widgets.map(toWidget) };
  });

  const refreshPathOf = Effect.fn("PanelWidgetService.refreshPathOf")(function* ({
    projectId,
    id,
  }: PanelWidgetTarget) {
    const rows = yield* sql<{ refreshPath: string | null }>`
      SELECT refresh_path AS "refreshPath" FROM panel_widgets
      WHERE project_id = ${projectId} AND widget_id = ${id}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("Could not read the panel widget.", cause)),
    );
    return rows[0]?.refreshPath ?? undefined;
  });

  /** Reads now and after every change to a widget. */
  const followChanges = <A>(read: Effect.Effect<A, PanelWidgetError>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => read)),
        );
      }),
    );

  const subscribeList: PanelWidgetService["Service"]["subscribeList"] = (projectId) =>
    followChanges(list(projectId));

  const projectRoot = Effect.fn("PanelWidgetService.projectRoot")(function* (projectId: ProjectId) {
    const project = yield* projects
      .get(projectId)
      .pipe(Effect.mapError((cause) => fail("Could not read the project.", cause)));
    if (Option.isNone(project)) return yield* fail("The project no longer exists.");
    return path.resolve(project.value.workspaceRoot);
  });

  /** The project's folder, now and each time the project moves. */
  const projectRoots = (projectId: ProjectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // The cursor comes before the read so a move between the two is not lost.
        const afterSequence = yield* events.latestApplicationSequence;
        const updates = events.streamProjectedApplicationEvents({
          afterSequence,
          project: ({ sequence }) => ({ sequence }),
          filter: (event) => "aggregateKind" in event && event.aggregateId === projectId,
        });
        return Stream.concat(
          Stream.fromEffect(projectRoot(projectId)),
          updates.pipe(Stream.mapEffect(() => projectRoot(projectId))),
        );
      }),
    ).pipe(
      Stream.catchIf(
        (error) => error._tag !== "PanelWidgetError",
        (cause) => Stream.fail(fail("Could not follow the project's folder.", cause)),
      ),
      Stream.changes,
    );

  // Windows ignores the case of a name, and reports whichever one the last save used.
  const foldCase = (name: string) => (platform === "win32" ? name.toLowerCase() : name);

  // The file can become a link, or its folder can, so every read checks again where it leads.
  const readData = Effect.fn("PanelWidgetService.readData")(function* (
    root: string,
    relativePath: string,
  ) {
    const waiting = (problem: string) => ({ _tag: "waiting", problem }) as const;
    const file = yield* workspaceFiles
      .readFile({ cwd: root, relativePath, allowMissing: true, contained: true })
      .pipe(
        Effect.result,
        Effect.repeat({
          // A path that leads out of the project is never tried again.
          while: Result.match({
            onSuccess: (read) => read.exists === false,
            onFailure: (error) =>
              error._tag === "WorkspaceFileSystemOperationError" &&
              BRIEF_READ_ERRORS.has((error.cause as NodeJS.ErrnoException).code),
          }),
          times: 2,
          schedule: Schedule.spaced("75 millis"),
        }),
        Effect.flatMap(Effect.fromResult),
        Effect.catchTags({
          WorkspacePathOutsideRootError: () => Effect.fail(outsideProject(relativePath, root)),
          WorkspaceFilePathEscapeError: () => Effect.fail(outsideProject(relativePath, root)),
          WorkspacePathNotFileError: () =>
            Effect.succeed(waiting(`${relativePath} is not a file.`)),
          WorkspaceBinaryFileError: () =>
            Effect.succeed(waiting(`${relativePath} is not a text file.`)),
          WorkspaceFileSystemOperationError: () =>
            Effect.succeed(waiting(`${relativePath} cannot be read.`)),
        }),
      );
    if ("_tag" in file) return file;
    if (file.exists === false) return waiting(`${relativePath} does not exist yet.`);
    if (file.byteLength > PANEL_WIDGET_MAX_DATA_BYTES) {
      return waiting(`${relativePath} is over ${PANEL_WIDGET_MAX_DATA_BYTES / 1024} KB.`);
    }
    return Option.isSome(parseJson(file.contents))
      ? ({ _tag: "data", json: file.contents } as const)
      : waiting(`${relativePath} is not valid JSON.`);
  });

  /** Watches the folder, not the file: a save that renames a new file into place ends a file watch. */
  const fileChanges = (file: string) => {
    const directory = path.dirname(file);
    const name = foldCase(path.basename(file));
    const watchFolder = Stream.unwrap(
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
        const events = fs.watch(directory, { onReady: markReady }).pipe(
          Stream.filter((event) => foldCase(path.basename(event.path)) === name),
          Stream.as(undefined),
          Stream.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Stream.empty,
          ),
          Stream.ignoreCause({ log: true }),
          Stream.ensuring(Effect.sync(markReady)),
        );
        // Signal once armed, to pick up a change made while the watch was starting.
        return Stream.merge(events, Stream.fromEffect(Deferred.await(ready)));
      }),
    );
    return watchDirectoryPath(directory, watchFolder, Effect.succeed(false)).pipe(
      Stream.provideService(FileSystem.FileSystem, fs),
      Stream.provideService(Path.Path, path),
      Stream.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Stream.empty
          : Stream.fromEffectDrain(
              Effect.logWarning("A panel widget's file watch stopped.", cause),
            ),
      ),
    );
  };

  /**
   * Watches the file a link leads to, since saving it changes nothing beside the link. Polls where
   * that is: a link further along the chain can be replaced in a folder nothing watches.
   */
  const linkTargetChanges = (root: string, file: string) => {
    const targetInProject = Effect.gen(function* () {
      const target = yield* resolveSymlinkTarget(file);
      if (target === file) return undefined;
      // The target need not exist yet, so its folder is what must be in the project.
      const folder = yield* fs.realPath(path.dirname(target));
      return isWithinRoot(path, folder, yield* fs.realPath(root))
        ? path.join(folder, path.basename(target))
        : undefined;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => undefined),
    );
    return Stream.tick("1 second").pipe(
      Stream.mapEffect(() => targetInProject),
      Stream.changes,
      Stream.switchMap((target) => (target === undefined ? Stream.empty : fileChanges(target))),
    );
  };

  const followFile = (root: string, relativePath: string) =>
    Stream.suspend(() => {
      const file = path.join(root, relativePath);
      const read = readData(root, relativePath).pipe(
        Effect.catchTags({
          PanelWidgetError: (error) =>
            Effect.succeed({ _tag: "waiting", problem: error.message } as const),
        }),
      );
      let lastJson: string | undefined;
      let lastProblem: string | undefined;
      // Keeps the page on its last good data while the file is missing, half-written or refused.
      const isNews = (event: PanelWidgetDataEvent) => {
        if (event._tag === "data") {
          if (event.json === lastJson) return false;
          lastJson = event.json;
          return true;
        }
        if (lastJson !== undefined || event.problem === lastProblem) return false;
        lastProblem = event.problem;
        return true;
      };
      return Stream.concat(
        Stream.fromEffect(read),
        Stream.merge(fileChanges(file), linkTargetChanges(root, file)).pipe(
          // Not a debounce: a file written without pause would never settle.
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
          Stream.mapEffect(() => Effect.sleep(SETTLE_DELAY).pipe(Effect.andThen(read))),
        ),
      ).pipe(Stream.filter(isNews));
    });

  const subscribeData: PanelWidgetService["Service"]["subscribeData"] = (target) =>
    followChanges(refreshPathOf(target)).pipe(
      Stream.changes,
      Stream.switchMap((refreshPath) =>
        refreshPath === undefined
          ? Stream.empty
          : projectRoots(target.projectId).pipe(
              Stream.switchMap((root) => followFile(root, refreshPath)),
            ),
      ),
    );

  const set: PanelWidgetService["Service"]["set"] = Effect.fn("PanelWidgetService.set")(function* ({
    projectId,
    id,
    title,
    html,
    refresh,
  }) {
    const root = yield* projectRoot(projectId);
    let refreshPath: string | null = null;
    let waiting: string | undefined;
    if (refresh !== undefined) {
      const requested = path.isAbsolute(refresh.path)
        ? path.relative(root, refresh.path)
        : refresh.path;
      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath: requested })
        .pipe(Effect.mapError(() => outsideProject(refresh.path, root)));
      refreshPath = resolved.relativePath;
      const first = yield* readData(root, refreshPath);
      if (first._tag === "waiting") waiting = first.problem;
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const write = Effect.gen(function* () {
      const others = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS "count" FROM panel_widgets
          WHERE project_id = ${projectId} AND widget_id <> ${id}
        `;
      if ((others[0]?.count ?? 0) >= MAX_WIDGETS_PER_PROJECT) {
        return yield* fail(
          `This project already has ${MAX_WIDGETS_PER_PROJECT} panel widgets. Update or delete one.`,
        );
      }
      yield* sql`
          INSERT INTO panel_widgets
            (project_id, widget_id, title, html, refresh_path, created_at, updated_at)
          VALUES (${projectId}, ${id}, ${title}, ${html}, ${refreshPath}, ${now}, ${now})
          ON CONFLICT (project_id, widget_id) DO UPDATE SET
            title = excluded.title, html = excluded.html,
            refresh_path = excluded.refresh_path, updated_at = excluded.updated_at
        `;
    });
    // Uninterruptible so a cancelled request cannot commit without telling subscribers.
    yield* sql.withTransaction(write).pipe(
      Effect.catchIf(
        (error) => error._tag !== "PanelWidgetError",
        (cause) => Effect.fail(fail("Could not save the panel widget.", cause)),
      ),
      Effect.tap(() => notifyChanged),
      Effect.uninterruptible,
    );
    return {
      widget: toWidget({ id, title, html, refreshPath, updatedAt: now }),
      ...(waiting === undefined ? {} : { waiting }),
    };
  });

  const remove: PanelWidgetService["Service"]["delete"] = Effect.fn("PanelWidgetService.delete")(
    function* ({ projectId, id }) {
      const deleted = yield* sql<{ id: string }>`
        DELETE FROM panel_widgets WHERE project_id = ${projectId} AND widget_id = ${id}
        RETURNING widget_id AS "id"
      `.pipe(
        Effect.mapError((cause) => fail("Could not delete the panel widget.", cause)),
        Effect.tap((rows) => (rows.length === 0 ? Effect.void : notifyChanged)),
        Effect.uninterruptible,
      );
      if (deleted.length === 0) return yield* fail(`This project has no panel widget ${id}.`);
      return { projectId, id };
    },
  );

  return PanelWidgetService.of({ list, subscribeList, subscribeData, set, delete: remove });
});

/** With the flag off, stored widgets are out of every caller's reach, the app's RPCs included. */
const refuse = () => fail("Panel widgets are turned off on this server.");
const refuseStream = () => Stream.fromEffect(refuse());
const disabled = PanelWidgetService.of({
  list: refuse,
  subscribeList: refuseStream,
  subscribeData: refuseStream,
  set: refuse,
  delete: refuse,
});

export const layer = Layer.effect(
  PanelWidgetService,
  Effect.flatMap(FeatureFlags.FeatureFlags, ({ panelWidgets }) =>
    panelWidgets ? make : Effect.succeed(disabled),
  ),
);
