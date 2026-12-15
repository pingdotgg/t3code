import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";

import type { MessageResolver } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { environmentPresentations } from "../state/environments.ts";
import { serverEnvironment } from "../state/server.ts";
import {
  HomeWidgetCache,
  homeWidgetPayloadWidgets,
  homeWidgetText,
  mergeHomeWidgetCache,
  type EnvironmentHomeWidgets,
} from "./homeWidgets.ts";
import type { createWidgetTheme } from "./widgetTheme.ts";

const CACHE_FILE = "home-widgets.json";
const decodeCache = Schema.decodeUnknownOption(Schema.fromJsonString(HomeWidgetCache));
const encodeCache = Schema.encodeSync(Schema.fromJsonString(HomeWidgetCache));

/** Every catalog environment, with its live widgets once a connected one has answered. */
export interface HomeWidgetSources {
  readonly catalog: ReadonlySet<EnvironmentId>;
  readonly environments: ReadonlyArray<EnvironmentHomeWidgets>;
}

export const homeWidgetSourcesAtom = Atom.make((get): HomeWidgetSources => {
  const catalog = new Set<EnvironmentId>();
  const environments: EnvironmentHomeWidgets[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    catalog.add(environmentId);
    if (presentation.connection.phase !== "connected") continue;
    const result = get(serverEnvironment.homeWidgetsLive({ environmentId, input: {} }));
    const widgets = AsyncResult.isSuccess(result)
      ? result.value.widgets
      : // A server without widgets rejects the stream; a dropped connection only interrupts it.
        AsyncResult.isFailure(result) && !Cause.hasInterruptsOnly(result.cause)
        ? []
        : null;
    environments.push({ environmentId, label: presentation.entry.target.label, widgets });
  }
  return { catalog, environments };
}).pipe(
  Atom.withEquality(
    (a: HomeWidgetSources, b: HomeWidgetSources) =>
      a.catalog.size === b.catalog.size &&
      [...a.catalog].every((id) => b.catalog.has(id)) &&
      JSON.stringify(a.environments) === JSON.stringify(b.environments),
  ),
  Atom.withLabel("nitro:home-widget-sources"),
);

let cache: HomeWidgetCache | undefined;
let lastCacheJson: string | undefined;

function loadCache(): HomeWidgetCache {
  if (cache !== undefined) return cache;
  let raw: string | undefined;
  try {
    raw = t3Platform().readCacheFileSync(CACHE_FILE);
  } catch {
    raw = undefined;
  }
  const decoded = raw === undefined ? undefined : decodeCache(raw);
  cache = decoded?._tag === "Some" ? decoded.value : {};
  lastCacheJson = raw;
  return cache;
}

export function publishHomeWidgets(
  sources: HomeWidgetSources,
  theme: ReturnType<typeof createWidgetTheme>,
  resolve: MessageResolver,
): void {
  cache = mergeHomeWidgetCache(loadCache(), sources.catalog, sources.environments);
  const cacheJson = encodeCache(cache);
  if (cacheJson !== lastCacheJson) {
    lastCacheJson = cacheJson;
    void t3Platform()
      .writeCacheFile(CACHE_FILE, cacheJson)
      .catch(() => undefined);
  }
  const payload = {
    theme,
    text: homeWidgetText(resolve),
    widgets: homeWidgetPayloadWidgets(cache),
  };
  t3Platform().setWidgetSnapshot("HomeWidget", JSON.stringify(payload), []);
}
