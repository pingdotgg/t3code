import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ThreadWidget,
  type ThreadWidgetChange,
  type ThreadWidgetChangeResult,
  ThreadWidgetData,
  ThreadWidgetError,
  ThreadWidgetId,
  type ThreadWidgetPinInput,
  type ThreadWidgetsResult,
} from "@t3tools/contracts/threadWidget";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import { MAX_WIDGET_ICON_LENGTH } from "@t3tools/shared/mcpAppHostApi";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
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
    ) => Stream.Stream<ThreadWidgetsResult, ThreadWidgetError>;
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
  }
>()("t3/threadWidgets/ThreadWidgetService") {}

const Row = Schema.Struct({
  widget: Schema.fromJsonString(ThreadWidget),
  path: Schema.NullOr(Schema.String),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const encodeData = Schema.encodeEffect(Schema.fromJsonString(ThreadWidgetData));
const isWidgetError = Schema.is(ThreadWidgetError);
const encodeWidget = Schema.encodeEffect(Schema.fromJsonString(ThreadWidget));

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
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const changes = yield* PubSub.unbounded<ThreadId>();

  // Not a numbered migration: this fork's number would hide the upstream one that later takes it.
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_widgets (
      widget_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      linked_thread_id TEXT,
      widget_json TEXT NOT NULL,
      source_path TEXT
    )
  `.pipe(Effect.orDie);

  const read = Effect.fn("ThreadWidgetService.read")(
    function* (where: "id" | "thread" | "agent", value: string) {
      const rows = yield* sql`
        SELECT widget_json AS "widget", source_path AS "path" FROM thread_widgets
        WHERE ${
          where === "id"
            ? sql`widget_id = ${value}`
            : where === "thread"
              ? sql`thread_id = ${value}`
              : sql`(thread_id = ${value} OR linked_thread_id = ${value})`
        }
        ORDER BY rowid
      `;
      return yield* decodeRows(rows);
    },
    Effect.mapError((cause) => fail("Could not read this thread's widgets.", cause)),
  );

  const store = Effect.fn("ThreadWidgetService.store")(function* (
    widget: ThreadWidget,
    path: string | null,
  ) {
    const json = yield* encodeWidget(widget);
    yield* sql`
      INSERT INTO thread_widgets (widget_id, thread_id, linked_thread_id, widget_json, source_path)
      VALUES (${widget.id}, ${widget.threadId}, ${widget.linkedThreadId ?? null}, ${json}, ${path})
      ON CONFLICT (widget_id) DO UPDATE SET
        linked_thread_id = excluded.linked_thread_id,
        widget_json = excluded.widget_json,
        source_path = excluded.source_path
    `;
  });

  // Uninterruptible so a cancelled request cannot commit without telling subscribers.
  const commit = <A extends { readonly threadId: ThreadId }, E>(write: Effect.Effect<A, E>) =>
    sql.withTransaction(write).pipe(
      Effect.mapError((error) =>
        isWidgetError(error) ? error : fail("Could not save the widget.", error),
      ),
      Effect.tap(({ threadId }) => PubSub.publish(changes, threadId)),
      Effect.uninterruptible,
    );

  const requireRoom = Effect.fn("ThreadWidgetService.requireRoom")(function* (threadId: ThreadId) {
    if ((yield* read("thread", threadId)).length >= MAX_WIDGETS_PER_THREAD) {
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
    Effect.map((id) => ThreadWidgetId.make(`thread-widget:${id}`)),
    Effect.orDie,
  );

  const list = (threadId: ThreadId) =>
    read("thread", threadId).pipe(
      Effect.map((rows) => ({ widgets: rows.map(({ widget }) => widget) })),
    );

  const forAgent = Effect.fn("ThreadWidgetService.forAgent")(function* (threadId: ThreadId) {
    const rows = yield* read("agent", threadId);
    return rows.map(({ widget, path }) => ({ ...widget, ...(path === null ? {} : { path }) }));
  });

  const pin = Effect.fn("ThreadWidgetService.pin")(function* (input: ThreadWidgetPinInput) {
    const id = yield* newId;
    return yield* commit(
      Effect.gen(function* () {
        const pinned = (yield* read("thread", input.threadId)).find(
          ({ widget }) => widget.source?.itemId === input.source.itemId,
        );
        if (pinned !== undefined) return pinned.widget;
        yield* requireRoom(input.threadId);
        const widget: ThreadWidget = { ...input, id, notifications: [], data: {}, version: 1 };
        yield* store(widget, null);
        return widget;
      }),
    );
  });

  const removePage = (app: unknown) => {
    const attachmentId = Predicate.isObject(app) ? app.attachmentId : undefined;
    const file =
      typeof attachmentId === "string"
        ? resolveAttachmentRelativePath({ attachmentsDir, relativePath: `${attachmentId}.html` })
        : null;
    return file === null
      ? Effect.void
      : fileSystem.remove(file, { force: true }).pipe(Effect.ignore);
  };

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
        const rows = yield* read("agent", page.threadId);
        // Asked twice for the same thing, an agent updates it instead of adding a second icon.
        const current = rows.find(({ widget }) =>
          page.id === undefined
            ? widget.threadId === page.threadId &&
              widget.source === undefined &&
              widget.name === page.name
            : widget.id === page.id,
        );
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
        yield* store(widget, page.path ?? current?.path ?? null);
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
    let removed: ThreadWidget | undefined;
    const changed = yield* commit(
      Effect.gen(function* () {
        const [row] = yield* read("id", id);
        if (row === undefined) return yield* fail("This widget is no longer pinned.");
        const next = edits.reduce<ThreadWidget | undefined>(
          (widget, edit) => (widget === undefined ? undefined : applyChange(widget, edit)),
          row.widget,
        );
        if (next === undefined) {
          yield* sql`DELETE FROM thread_widgets WHERE widget_id = ${id}`;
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
    return changed;
  }, Effect.uninterruptible);

  return ThreadWidgetService.of({
    subscribe: (threadId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading so a change between the two is not lost.
          const subscription = yield* PubSub.subscribe(changes);
          return Stream.concat(
            Stream.fromEffect(list(threadId)),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((changed) => changed === threadId),
              // A slow reader needs only the newest list, but must not miss that there is one.
              Stream.buffer({ capacity: 1, strategy: "sliding" }),
              Stream.mapEffect(() => list(threadId)),
            ),
          );
        }),
      ),
    forAgent,
    pin,
    publish,
    change,
  });
});

export const layer = Layer.effect(ThreadWidgetService, make);
