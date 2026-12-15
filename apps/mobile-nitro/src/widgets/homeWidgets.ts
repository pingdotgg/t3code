import { HomeWidgetElement, type EnvironmentId, type HomeWidget } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { msg } from "gt-i18n";

import type { MessageResolver } from "../i18n/messages.ts";

/** What the native Home Screen widget reads; see ios/ReactNitroWidgets/HomeWidget.swift. */
export const HomeWidgetEntry = Schema.Struct({
  key: Schema.String,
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

export function homeWidgetEntries(
  environmentId: EnvironmentId,
  label: string,
  widgets: ReadonlyArray<HomeWidget>,
): ReadonlyArray<HomeWidgetEntry> {
  return widgets.map((widget) => ({
    key: `${environmentId}/${widget.id}`,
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
    empty: resolve(msg("Ask an agent in T3 Code to make a widget")),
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
