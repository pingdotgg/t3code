import { HomeWidgetId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HomeWidget,
  HomeWidgetContent,
  HomeWidgetError,
  type HomeWidgetApplyEditsInput,
  type HomeWidgetApplyEditsResult,
  type HomeWidgetElement,
  type HomeWidgetListResult,
} from "@t3tools/contracts/homeWidget";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** Enough for any real Home Screen; stops a looping agent from filling the table. */
const MAX_HOME_WIDGETS = 50;

export class HomeWidgetService extends Context.Service<
  HomeWidgetService,
  {
    readonly list: () => Effect.Effect<HomeWidgetListResult, HomeWidgetError>;
    readonly subscribeList: () => Stream.Stream<HomeWidgetListResult, HomeWidgetError>;
    /** Creates the widget without an `id`, otherwise replaces that widget's content. */
    readonly set: (input: {
      readonly id?: HomeWidgetId | undefined;
      readonly content: HomeWidgetContent;
      readonly threadId?: ThreadId | undefined;
    }) => Effect.Effect<HomeWidget, HomeWidgetError>;
    readonly delete: (
      id: HomeWidgetId,
    ) => Effect.Effect<{ readonly id: HomeWidgetId }, HomeWidgetError>;
    /** Bakes in the phone's toggles and counters whose elements an agent has not moved since. */
    readonly applyEdits: (
      input: HomeWidgetApplyEditsInput,
    ) => Effect.Effect<HomeWidgetApplyEditsResult, HomeWidgetError>;
  }
>()("t3/homeWidgets/HomeWidgetService") {}

const Row = Schema.Struct({
  id: HomeWidgetId,
  title: Schema.String,
  elements: Schema.fromJsonString(HomeWidgetContent.fields.elements),
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const ListRow = Schema.Struct({
  ...Row.fields,
  // Reads skip element types a newer server wrote; writes and phone edits keep `Row`.
  elements: Schema.fromJsonString(HomeWidget.fields.elements),
});

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row));
const decodeListRows = Schema.decodeUnknownEffect(Schema.Array(ListRow));
const decodeSavedRow = Schema.decodeUnknownEffect(Schema.Tuple([Row]));
const encodeElements = Schema.encodeEffect(
  Schema.fromJsonString(HomeWidgetContent.fields.elements),
);

const toWidget = (row: typeof Row.Type): HomeWidget => ({
  id: row.id,
  title: row.title,
  elements: row.elements,
  ...(row.threadId === null ? {} : { threadId: row.threadId as ThreadId }),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const hasPromptButton = (elements: ReadonlyArray<HomeWidgetElement>): boolean =>
  elements.some(
    (element) =>
      (element.type === "button" && element.action.type === "prompt") ||
      (element.type === "row" &&
        element.items.some((item) => item.type === "button" && item.action.type === "prompt")),
  );

/** Applies each tap whose element (and list item) still has the label (or text) it was made on. */
const applyPhoneEdits = (
  elements: ReadonlyArray<HomeWidgetElement>,
  { items, counters }: Pick<HomeWidgetApplyEditsInput, "items" | "counters">,
) => {
  let applied = 0;
  const next = elements.map((element, index): HomeWidgetElement => {
    if (element.type === "list" && element.toggleable === true) {
      return {
        ...element,
        items: element.items.map((item, itemIndex) => {
          const edit = items.findLast(
            (edit) => edit.element === index && edit.item === itemIndex && edit.text === item.text,
          );
          if (edit === undefined) return item;
          applied++;
          return { ...item, done: edit.done };
        }),
      };
    }
    if (element.type === "counter") {
      const edit = counters.findLast(
        (edit) => edit.element === index && edit.label === element.label,
      );
      if (edit === undefined) return element;
      applied++;
      return { ...element, value: edit.value };
    }
    return element;
  });
  return { elements: next, applied };
};

/** `updated_at` is the widget's version, so every change must move it forward. */
const nextUpdatedAt = (previous: string | undefined, now: string): string => {
  if (previous === undefined || now > previous) return now;
  return DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(previous), { milliseconds: 1 }));
};

const fail = (message: string, extra?: { widgetId?: HomeWidgetId; cause?: unknown }) =>
  new HomeWidgetError({ message, ...extra });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  // Every change re-emits the whole list, so slow subscribers need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);
  const columns = sql`widget_id AS "id", title, elements_json AS "elements", thread_id AS "threadId",
    created_at AS "createdAt", updated_at AS "updatedAt"`;

  const list = Effect.fn("HomeWidgetService.list")(function* () {
    const rows = yield* sql`
      SELECT ${columns}
      FROM home_widgets
      ORDER BY updated_at DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) => fail("Could not read Home Screen widgets.", { cause })),
    );
    const widgets = yield* decodeListRows(rows).pipe(
      Effect.mapError((cause) => fail("Stored Home Screen widgets are unreadable.", { cause })),
    );
    return { widgets: widgets.map(toWidget) };
  });

  const subscribeList: HomeWidgetService["Service"]["subscribeList"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
        );
      }),
    );

  const set: HomeWidgetService["Service"]["set"] = Effect.fn("HomeWidgetService.set")(function* ({
    id,
    content,
    threadId,
  }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const elementsJson = yield* encodeElements(content.elements).pipe(
      Effect.mapError((cause) => fail("Widget content is invalid.", { cause })),
    );
    const needsThread = hasPromptButton(content.elements);
    const write = Effect.gen(function* () {
      if (needsThread && threadId === undefined) {
        const existing =
          id === undefined
            ? []
            : yield* sql<{ threadId: string | null }>`
                SELECT thread_id AS "threadId" FROM home_widgets WHERE widget_id = ${id}
              `;
        if ((existing[0]?.threadId ?? null) === null) {
          return yield* fail(
            "A prompt button sends to the thread that set the widget. Set it from a thread, or use another action.",
          );
        }
      }
      if (id !== undefined) {
        const previous = yield* sql<{ updatedAt: string }>`
          SELECT updated_at AS "updatedAt" FROM home_widgets WHERE widget_id = ${id}
        `;
        const updatedAt = nextUpdatedAt(previous[0]?.updatedAt, now);
        const updated = yield* sql`
            UPDATE home_widgets
            SET title = ${content.title}, elements_json = ${elementsJson},
              thread_id = COALESCE(${threadId ?? null}, thread_id), updated_at = ${updatedAt}
            WHERE widget_id = ${id}
            RETURNING ${columns}
          `;
        if (updated.length === 0) {
          return yield* fail(`No Home Screen widget has id ${id}. Call t3_widget_list.`, {
            widgetId: id,
          });
        }
        return updated;
      }
      const counted = yield* sql<{
        count: number;
      }>`SELECT COUNT(*) AS "count" FROM home_widgets`;
      const count = counted[0]?.count ?? 0;
      if (count >= MAX_HOME_WIDGETS) {
        return yield* fail(
          `There are already ${MAX_HOME_WIDGETS} Home Screen widgets. Update or delete one.`,
        );
      }
      const created = HomeWidgetId.make(`home-widget:${yield* random.uuidV4()}`);
      return yield* sql`
          INSERT INTO home_widgets (widget_id, title, elements_json, thread_id, created_at, updated_at)
          VALUES (${created}, ${content.title}, ${elementsJson}, ${threadId ?? null}, ${now}, ${now})
          RETURNING ${columns}
        `;
    });
    // Decoding only the saved row keeps an unreadable neighbour from failing this save.
    // Uninterruptible so a cancelled request cannot commit without telling subscribers.
    return yield* sql.withTransaction(write.pipe(Effect.flatMap(decodeSavedRow))).pipe(
      Effect.map(([saved]) => toWidget(saved)),
      Effect.catchIf(
        (error) => error._tag !== "HomeWidgetError",
        (cause) => Effect.fail(fail("Could not save the Home Screen widget.", { cause })),
      ),
      Effect.tap(() => notifyChanged),
      Effect.uninterruptible,
    );
  });

  const remove: HomeWidgetService["Service"]["delete"] = Effect.fn("HomeWidgetService.delete")(
    function* (id) {
      const deleted = yield* sql<{ id: string }>`
        DELETE FROM home_widgets WHERE widget_id = ${id} RETURNING widget_id AS "id"
      `.pipe(
        Effect.mapError((cause) =>
          fail("Could not delete the Home Screen widget.", { widgetId: id, cause }),
        ),
        Effect.tap((rows) => (rows.length === 0 ? Effect.void : notifyChanged)),
        Effect.uninterruptible,
      );
      if (deleted.length === 0) {
        return yield* fail(`No Home Screen widget has id ${id}.`, { widgetId: id });
      }
      return { id };
    },
  );

  const applyEdits: HomeWidgetService["Service"]["applyEdits"] = Effect.fn(
    "HomeWidgetService.applyEdits",
  )(function* ({ id, items, counters }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    const write = Effect.gen(function* () {
      const rows = yield* sql`
        SELECT widget_id AS "id", title, elements_json AS "elements", thread_id AS "threadId",
          created_at AS "createdAt", updated_at AS "updatedAt"
        FROM home_widgets
        WHERE widget_id = ${id}
      `;
      const [row] = yield* decodeRows(rows);
      if (row === undefined) return { applied: 0 };
      const { elements, applied } = applyPhoneEdits(row.elements, { items, counters });
      if (applied === 0) return { applied };
      const elementsJson = yield* encodeElements(elements);
      const updatedAt = nextUpdatedAt(row.updatedAt, now);
      yield* sql`
        UPDATE home_widgets
        SET elements_json = ${elementsJson}, updated_at = ${updatedAt}
        WHERE widget_id = ${id}
      `;
      return { applied, updatedAt };
    });
    return yield* sql.withTransaction(write).pipe(
      Effect.mapError((cause) =>
        fail("Could not save the widget's changes.", { widgetId: id, cause }),
      ),
      Effect.tap(({ applied }) => (applied === 0 ? Effect.void : notifyChanged)),
      Effect.uninterruptible,
    );
  });

  return HomeWidgetService.of({ list, subscribeList, set, delete: remove, applyEdits });
});

export const layer = Layer.effect(HomeWidgetService, make);
