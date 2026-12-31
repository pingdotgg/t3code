import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ThreadWidget,
  type ThreadWidgetChange,
  type ThreadWidgetChangeResult,
  ThreadWidgetData,
  ThreadWidgetError,
  ThreadWidgetId,
  type ThreadWidgetPinInput,
  type ThreadWidgetsEvent,
} from "@t3tools/contracts/threadWidget";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import {
  MAX_WIDGET_ICON_LENGTH,
  MAX_WIDGET_NOTIFICATION_DATA_LENGTH,
} from "@t3tools/shared/mcpAppHostApi";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveAttachmentRelativePath } from "./attachmentPaths.ts";
import * as ServerConfig from "./config.ts";
import { snapshotMcpApp } from "./mcpApps/McpAppSnapshot.ts";

const MAX_WIDGETS_PER_THREAD = 12;
const MAX_NOTIFICATIONS = 20;
const MAX_DATA_LENGTH = 512 * 1024;

export interface ThreadWidgetPage {
  readonly threadId: ThreadId;
  readonly id?: ThreadWidgetId | undefined;
  readonly name: string;
  readonly icon?: string | undefined;
  readonly html: string;
  readonly path?: string | undefined;
  /** Used only when this creates the widget, so an update never resets what the user has. */
  readonly data?: ThreadWidgetData | undefined;
}

/** A widget with the file its page was published from, for the agents that edit it. */
export type ThreadWidgetSource = ThreadWidget & { readonly path?: string };

export class ThreadWidgetService extends Context.Service<
  ThreadWidgetService,
  {
    readonly subscribe: (
      threadId: ThreadId,
    ) => Stream.Stream<ThreadWidgetsEvent, ThreadWidgetError>;
    /** The widgets a thread's agent may use: its own and those whose messages come to it. */
    readonly forAgent: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadWidgetSource>, ThreadWidgetError>;
    readonly pin: (
      input: ThreadWidgetPinInput,
    ) => Effect.Effect<ThreadWidgetChangeResult, ThreadWidgetError>;
    /** Shows a page as a widget, or replaces the page of one that is already there. */
    readonly publish: (
      page: ThreadWidgetPage,
    ) => Effect.Effect<ThreadWidget & { readonly created: boolean }, ThreadWidgetError>;
    readonly change: (
      id: ThreadWidgetId,
      ...changes: ReadonlyArray<ThreadWidgetChange>
    ) => Effect.Effect<ThreadWidgetChangeResult, ThreadWidgetError>;
    /**
     * Removes a deleted thread's widgets. One that only sends to it stays linked, so its user is
     * asked for another thread instead of their messages going to one they did not pick.
     */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ThreadWidgetError>;
  }
>()("t3/threadWidgets/ThreadWidgetService") {}

/** What a widget's file holds. */
const StoredWidget = Schema.fromJsonString(
  Schema.Struct({
    /** Its place among the thread's icons. */
    order: Schema.Int,
    path: Schema.optionalKey(Schema.String),
    widget: ThreadWidget,
  }),
);
type StoredWidget = typeof StoredWidget.Type;
const decodeStored = Schema.decodeUnknownEffect(StoredWidget);
const encodeStored = Schema.encodeEffect(StoredWidget);
const fileName = (id: ThreadWidgetId) => `${id}.json`;
const encodeData = Schema.encodeEffect(Schema.fromJsonString(ThreadWidgetData));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const isWidgetError = Schema.is(ThreadWidgetError);

const readRetry = Schedule.exponential("100 millis").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(10))),
  ),
);

const fail = (message: string, cause?: unknown) =>
  new ThreadWidgetError({ message, ...(cause === undefined ? {} : { cause }) });

const isObject = (value: unknown): value is ThreadWidgetData =>
  Predicate.isObject(value) && !Array.isArray(value);

function mergeWidgetData(data: ThreadWidgetData, patch: ThreadWidgetData): ThreadWidgetData {
  const next = new Map(Object.entries(data));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) next.delete(key);
    else if (isObject(value)) {
      const previous = next.get(key);
      next.set(key, mergeWidgetData(isObject(previous) ? previous : {}, value));
    } else next.set(key, value);
  }
  return Object.fromEntries(next);
}

/** The change itself; `undefined` when it takes the widget away. */
function applyChange(widget: ThreadWidget, change: ThreadWidgetChange): ThreadWidget | undefined {
  switch (change.type) {
    case "set": {
      const { type: _type, ...fields } = change;
      const kept = Object.entries({ ...widget, ...fields }).filter(([, value]) => value !== null);
      return Object.fromEntries(kept) as unknown as ThreadWidget;
    }
    case "data":
      return { ...widget, data: mergeWidgetData(widget.data, change.patch) };
    case "notify":
      return {
        ...widget,
        notifications: [
          change.notification,
          ...widget.notifications.filter(({ id }) => id !== change.notification.id),
        ].slice(0, MAX_NOTIFICATIONS),
      };
    case "dismiss":
      return {
        ...widget,
        notifications:
          change.id === undefined ? [] : widget.notifications.filter(({ id }) => id !== change.id),
      };
    case "read":
      return {
        ...widget,
        notifications: widget.notifications.map((entry) => ({ ...entry, read: true })),
      };
    case "remove":
      return undefined;
  }
}

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir, stateDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(stateDir, "widgets");
  const lock = yield* Semaphore.make(1);
  let loaded: Map<ThreadWidgetId, StoredWidget> | undefined;
  const changes = yield* PubSub.unbounded<{
    readonly threadId: ThreadId;
    readonly id: ThreadWidgetId;
  }>();

  const readFiles = Effect.fn("ThreadWidgetService.readFiles")(
    function* () {
      const names = yield* fileSystem.readDirectory(directory).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed([]),
        ),
      );
      const stored = yield* Effect.forEach(
        names.filter((name) => name.endsWith(".json")),
        (name) =>
          fileSystem.readFileString(path.join(directory, name)).pipe(
            // Virus scanners and backups lock files for a moment on Windows.
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 20 }),
            Effect.flatMap((json) =>
              decodeStored(json).pipe(
                Effect.filterOrFail(
                  ({ widget }) => fileName(widget.id) === name,
                  () => fail("The file is not named after its widget."),
                ),
                // One damaged file must not take the other widgets with it.
                Effect.catch((cause) =>
                  Effect.logWarning("Skipped a damaged widget file.", { name, cause }),
                ),
              ),
            ),
          ),
        { concurrency: 16 },
      );
      return new Map(
        stored
          .filter((entry) => entry !== undefined)
          .toSorted((a, b) => a.order - b.order)
          .map((entry) => [entry.widget.id, entry]),
      );
    },
    Effect.mapError((cause) => fail("Could not read the widgets.", cause)),
  );
  const load = Effect.suspend(() =>
    loaded === undefined
      ? lock.withPermits(1)(
          Effect.suspend(() =>
            loaded === undefined
              ? readFiles().pipe(Effect.tap((files) => Effect.sync(() => (loaded = files))))
              : Effect.succeed(loaded),
          ),
        )
      : Effect.succeed(loaded),
  );
  const read = (matches: (widget: ThreadWidget) => boolean) =>
    load.pipe(Effect.map((saved) => [...saved.values()].filter(({ widget }) => matches(widget))));
  const readThread = (threadId: ThreadId) => read((widget) => widget.threadId === threadId);
  const readForAgent = (threadId: ThreadId) =>
    read((widget) => widget.threadId === threadId || widget.linkedThreadId === threadId);

  const store = Effect.fn("ThreadWidgetService.store")(function* (
    widget: ThreadWidget,
    source: string | undefined,
  ) {
    const saved = yield* load;
    const order =
      saved.get(widget.id)?.order ??
      Math.max(0, ...[...saved.values()].map((entry) => entry.order)) + 1;
    const entry = { order, ...(source === undefined ? {} : { path: source }), widget };
    yield* writeFileStringAtomically({
      filePath: path.join(directory, fileName(widget.id)),
      contents: yield* encodeStored(entry),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    saved.set(widget.id, entry);
  });
  const forget = Effect.fn("ThreadWidgetService.forget")(function* (id: ThreadWidgetId) {
    const saved = yield* load;
    yield* fileSystem.remove(path.join(directory, fileName(id)), { force: true });
    saved.delete(id);
  });

  // Uninterruptible so a cancelled request cannot save without telling subscribers.
  const commit = <A extends Pick<ThreadWidget, "id" | "threadId">, E>(write: Effect.Effect<A, E>) =>
    load.pipe(
      Effect.andThen(lock.withPermits(1)(write)),
      Effect.mapError((error) =>
        isWidgetError(error) ? error : fail("Could not save the widget.", error),
      ),
      Effect.tap(({ id, threadId }) => PubSub.publish(changes, { id, threadId })),
      Effect.uninterruptible,
    );

  const requireRoom = Effect.fn("ThreadWidgetService.requireRoom")(function* (threadId: ThreadId) {
    if ((yield* readThread(threadId)).length >= MAX_WIDGETS_PER_THREAD) {
      return yield* fail(`A thread holds up to ${MAX_WIDGETS_PER_THREAD} widgets. Unpin one.`);
    }
  });
  const requireDataFits = Effect.fn("ThreadWidgetService.requireDataFits")(function* (
    data: ThreadWidgetData,
  ) {
    if ((yield* encodeData(data)).length > MAX_DATA_LENGTH) {
      return yield* fail("A widget keeps up to 512 KB of data.");
    }
  });
  const newId = random.uuidV4().pipe(
    Effect.map((id) => ThreadWidgetId.make(`thread-widget-${id}`)),
    Effect.orDie,
  );

  const all = (threadId: ThreadId) =>
    readThread(threadId).pipe(
      Effect.map((rows) => ({ type: "all" as const, widgets: rows.map(({ widget }) => widget) })),
    );
  const changed = (ids: ReadonlyArray<ThreadWidgetId>) =>
    read(({ id }) => ids.includes(id)).pipe(
      Effect.map((rows) => {
        const widgets = rows.map(({ widget }) => widget);
        const kept = new Set(widgets.map(({ id }) => id));
        return { type: "changed" as const, widgets, removed: ids.filter((id) => !kept.has(id)) };
      }),
    );

  const forAgent = Effect.fn("ThreadWidgetService.forAgent")(function* (threadId: ThreadId) {
    const rows = yield* readForAgent(threadId);
    return rows.map(({ widget, path }) => ({ ...widget, ...(path === undefined ? {} : { path }) }));
  });

  const pin = Effect.fn("ThreadWidgetService.pin")(function* (input: ThreadWidgetPinInput) {
    const id = yield* newId;
    return yield* commit(
      Effect.gen(function* () {
        const pinned = (yield* readThread(input.threadId)).find(
          ({ widget }) => widget.source?.itemId === input.source.itemId,
        );
        if (pinned !== undefined) return pinned.widget;
        yield* requireRoom(input.threadId);
        const widget: ThreadWidget = { ...input, id, notifications: [], data: {}, version: 1 };
        yield* store(widget, undefined);
        return widget;
      }),
    );
  });

  const deletePage = (app: unknown) => {
    const attachmentId = Predicate.isObject(app) ? app.attachmentId : undefined;
    const file =
      typeof attachmentId === "string"
        ? resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${attachmentId}.html` })
        : null;
    return file === null ? Effect.void : fileSystem.remove(file, { force: true });
  };
  const removePage = (app: unknown) => deletePage(app).pipe(Effect.ignore);

  // Uninterruptible so a cancelled request cannot remove the page of a widget it has just saved.
  const publish = Effect.fn("ThreadWidgetService.publish")(function* (page: ThreadWidgetPage) {
    const id = page.id ?? (yield* newId);
    const resourceUri = `ui://t3-code/${encodeURIComponent(id)}`;
    const app = yield* snapshotMcpApp({
      attachmentsDir,
      threadId: page.threadId,
      server: page.name,
      tool: "thread_widget_publish",
      resourceUri,
      contents: [{ uri: resourceUri, mimeType: MCP_APP_MIME_TYPE, text: page.html }],
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.mapError((cause) => fail("Could not store the widget's page.", cause)),
    );
    if (app === undefined) return yield* fail("The page is empty or over 5 MB.");
    return yield* commit(
      Effect.gen(function* () {
        const rows = yield* readForAgent(page.threadId);
        // Asked twice for the same thing, an agent updates it instead of adding a second icon.
        const sameName = rows.filter(
          ({ widget }) => widget.source === undefined && widget.name === page.name,
        );
        const own = sameName.find(({ widget }) => widget.threadId === page.threadId);
        if (page.id === undefined && own === undefined && sameName.length > 1) {
          return yield* fail(
            "Several widgets linked to this thread have that name. Pass the id of one, from thread_widget_read.",
          );
        }
        const current =
          page.id === undefined
            ? (own ?? sameName[0])
            : rows.find(({ widget }) => widget.id === page.id);
        if (page.id !== undefined && current === undefined) {
          return yield* fail("This thread has no widget with that id. Call thread_widget_read.");
        }
        if (current === undefined) {
          yield* requireRoom(page.threadId);
          yield* requireDataFits(page.data ?? {});
        }
        const { source: _source, ...previous } = current?.widget ?? {
          id,
          threadId: page.threadId,
          notifications: [],
          data: page.data ?? {},
          version: 0,
        };
        const widget: ThreadWidget = {
          ...previous,
          name: page.name,
          ...(page.icon === undefined ? {} : { icon: page.icon }),
          app: app as unknown as ThreadWidget["app"],
          version: previous.version + 1,
        };
        yield* store(widget, page.path ?? current?.path);
        return { ...widget, created: current === undefined, replaced: current?.widget };
      }),
    ).pipe(
      Effect.onError(() => removePage(app)),
      Effect.tap(({ replaced }) =>
        replaced === undefined || replaced.source !== undefined
          ? Effect.void
          : removePage(replaced.app),
      ),
    );
  }, Effect.uninterruptible);

  const change = Effect.fn("ThreadWidgetService.change")(function* (
    id: ThreadWidgetId,
    ...edits: ReadonlyArray<ThreadWidgetChange>
  ) {
    for (const edit of edits) {
      if (edit.type !== "notify" || edit.notification.data === undefined) continue;
      const json = yield* encodeJson(edit.notification.data).pipe(
        Effect.mapError((cause) => fail("Could not save the widget.", cause)),
      );
      if (json.length > MAX_WIDGET_NOTIFICATION_DATA_LENGTH) {
        return yield* fail("A notification carries up to 4 KB of data.");
      }
    }
    let removed: ThreadWidget | undefined;
    const saved = yield* commit(
      Effect.gen(function* () {
        const row = (yield* load).get(id);
        if (row === undefined) return yield* fail("This widget is no longer pinned.");
        const next = edits.reduce<ThreadWidget | undefined>(
          (widget, edit) => (widget === undefined ? undefined : applyChange(widget, edit)),
          row.widget,
        );
        if (next === undefined) {
          yield* forget(id);
          removed = row.widget;
          return row.widget;
        }
        if ((next.icon?.length ?? 0) > MAX_WIDGET_ICON_LENGTH) {
          return yield* fail("The icon is over 32 KB.");
        }
        yield* requireDataFits(next.data);
        const widget = { ...next, version: row.widget.version + 1 };
        yield* store(widget, row.path);
        return widget;
      }),
    );
    if (removed !== undefined && removed.source === undefined) yield* removePage(removed.app);
    return saved;
  }, Effect.uninterruptible);

  const deleteForThread = Effect.fn("ThreadWidgetService.deleteForThread")(function* (
    threadId: ThreadId,
  ) {
    yield* load;
    // Listed under the lock, so a widget still being saved is deleted too.
    yield* lock
      .withPermits(1)(
        Effect.gen(function* () {
          for (const { widget } of yield* readThread(threadId)) {
            // The page first: one that cannot be deleted keeps its widget, so a retry finds it.
            if (widget.source === undefined) yield* deletePage(widget.app);
            yield* forget(widget.id);
            yield* PubSub.publish(changes, { id: widget.id, threadId });
          }
        }),
      )
      .pipe(Effect.mapError((cause) => fail("Could not delete the thread's widgets.", cause)));
  }, Effect.uninterruptible);

  return ThreadWidgetService.of({
    subscribe: (threadId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading so a change between the two is not lost.
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.fromEffect(
              all(threadId).pipe(
                Effect.tapError((error) => Effect.logWarning(error.message, { cause: error })),
                // oxlint-disable-next-line t3code/no-unbounded-retry -- clients do not subscribe again after a failure, so this waits out a file locked for longer than one read does
                Effect.retry(readRetry),
              ),
            ),
            // All that changed while a slow reader was busy arrives together, each widget once.
            Stream.fromEffectRepeat(PubSub.takeAll(subscription)).pipe(
              Stream.map((batch) => [
                ...new Set(
                  batch.filter((change) => change.threadId === threadId).map(({ id }) => id),
                ),
              ]),
              Stream.filter((ids) => ids.length > 0),
              Stream.mapEffect(changed),
            ),
          );
        }),
      ),
    forAgent,
    pin,
    publish,
    change,
    deleteForThread,
  });
});

export const layer = Layer.effect(ThreadWidgetService, make);
