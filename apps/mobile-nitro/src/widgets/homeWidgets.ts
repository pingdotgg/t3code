import { EnvironmentId, HomeWidgetId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HomeWidgetElement, type HomeWidget } from "@t3tools/contracts/homeWidget";
import * as Schema from "effect/Schema";

import { msg } from "gt-i18n";

import type { MessageResolver } from "../i18n/messages.ts";

/** What the native Home Screen widget reads; see ios/ReactNitroWidgets/HomeWidget.swift. */
export const HomeWidgetEntry = Schema.Struct({
  key: Schema.String,
  // Optional so caches written before interactive widgets still decode.
  widgetId: Schema.optionalKey(HomeWidgetId),
  environmentId: Schema.optionalKey(EnvironmentId),
  threadId: Schema.optionalKey(ThreadId),
  title: Schema.String,
  environmentLabel: Schema.String,
  elements: Schema.Array(HomeWidgetElement),
  link: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
});
export type HomeWidgetEntry = typeof HomeWidgetEntry.Type;

/** Last known widgets per environment, so an offline machine's widgets stay on the Home Screen. */
export const HomeWidgetCache = Schema.Record(Schema.String, Schema.Array(HomeWidgetEntry));
export type HomeWidgetCache = typeof HomeWidgetCache.Type;

export interface EnvironmentHomeWidgets {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** `null` while unknown (connecting, or the stream dropped): keep what the cache has. */
  readonly widgets: ReadonlyArray<HomeWidget> | null;
}

export function homeWidgetKey(environmentId: EnvironmentId, widgetId: string): string {
  return `${environmentId}/${widgetId}`;
}

export function homeWidgetEntries(
  environmentId: EnvironmentId,
  label: string,
  widgets: ReadonlyArray<HomeWidget>,
): ReadonlyArray<HomeWidgetEntry> {
  return widgets.map((widget) => ({
    key: homeWidgetKey(environmentId, widget.id),
    widgetId: widget.id,
    environmentId,
    ...(widget.threadId === undefined ? {} : { threadId: widget.threadId }),
    title: widget.title,
    environmentLabel: label,
    elements: widget.elements,
    ...(widget.threadId === undefined
      ? {}
      : {
          link: `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(widget.threadId)}`,
        }),
    updatedAt: widget.updatedAt,
  }));
}

/** Environments that left the catalog drop out; unknown ones keep their cached widgets. */
export function mergeHomeWidgetCache(
  cache: HomeWidgetCache,
  catalog: ReadonlySet<EnvironmentId>,
  environments: ReadonlyArray<EnvironmentHomeWidgets>,
): HomeWidgetCache {
  const next: Record<string, ReadonlyArray<HomeWidgetEntry>> = {};
  for (const [environmentId, entries] of Object.entries(cache)) {
    if (catalog.has(environmentId as EnvironmentId)) next[environmentId] = entries;
  }
  for (const { environmentId, label, widgets } of environments) {
    if (widgets !== null) next[environmentId] = homeWidgetEntries(environmentId, label, widgets);
  }
  return next;
}

export function homeWidgetText(resolve: MessageResolver) {
  return {
    empty: resolve(msg("Ask an agent in base-layer to make a widget")),
    deleted: resolve(msg("This widget was deleted")),
    updated: resolve(msg("Updated {time}")),
    chooseWidget: resolve(msg("Choose a widget")),
  };
}

export function homeWidgetPayloadWidgets(cache: HomeWidgetCache): ReadonlyArray<HomeWidgetEntry> {
  return Object.values(cache)
    .flat()
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

/** Taps on interactive widgets the server has not seen, keyed by entry key (see the native spec). */
export const HomeWidgetEdits = Schema.Record(
  Schema.String,
  Schema.Struct({
    /** Bumped on every tap, so removal can skip an entry tapped again since it was read. */
    rev: Schema.Number,
    items: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ text: Schema.String, done: Schema.Boolean })),
    ),
    counters: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Struct({ label: Schema.String, value: Schema.Number })),
    ),
  }),
);
export type HomeWidgetEdits = typeof HomeWidgetEdits.Type;

export function homeWidgetEditInput(edit: HomeWidgetEdits[string]) {
  const items = Object.entries(edit.items ?? {}).flatMap(([path, { text, done }]) => {
    const [element, item] = path.split(".").map(Number);
    return Number.isInteger(element) && Number.isInteger(item)
      ? [{ element: element!, item: item!, text, done }]
      : [];
  });
  const counters = Object.entries(edit.counters ?? {}).flatMap(([path, { label, value }]) => {
    const element = Number(path);
    return Number.isInteger(element) && Number.isInteger(value) ? [{ element, label, value }] : [];
  });
  return { items, counters };
}

/**
 * The taps the server would still apply. A tap on an element an agent moved or renamed is gone,
 * as the server would skip it. With `exceptShown`, one the snapshot already shows has landed.
 */
export function unsyncedHomeWidgetEdits(
  elements: ReadonlyArray<HomeWidgetElement>,
  edit: HomeWidgetEdits[string],
  exceptShown: boolean,
) {
  const { items, counters } = homeWidgetEditInput(edit);
  return {
    items: items.filter(({ element, item, text, done }) => {
      const list = elements[element];
      const shown =
        list?.type === "list" && list.toggleable === true ? list.items[item] : undefined;
      return shown?.text === text && !(exceptShown && (shown.done ?? false) === done);
    }),
    counters: counters.filter(({ element, label, value }) => {
      const counter = elements[element];
      return (
        counter?.type === "counter" &&
        counter.label === label &&
        !(exceptShown && counter.value === value)
      );
    }),
  };
}
