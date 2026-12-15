import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../state/registry.ts";

import type { MessageResolver } from "../i18n/messages.ts";
import { t3Platform } from "../platform/native.ts";
import { environmentPresentations } from "../state/environments.ts";
import { serverEnvironment } from "../state/server.ts";
import {
  HomeWidgetCache,
  HomeWidgetEdits,
  homeWidgetEditInput,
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

/** A server older than Home Screen widgets rejects the method with this defect (effect RpcServer). */
export function isUnsupportedServer(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((reason) => {
    if (!Cause.isDieReason(reason)) return false;
    const defect = reason.defect;
    const message = Predicate.hasProperty(defect, "message") ? defect.message : defect;
    return typeof message === "string" && message.startsWith("Unknown request tag");
  });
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
      : // Only a server without the method (an unknown-tag defect) means it has no widgets;
        // a dropped connection or a typed error keeps the cached list.
        AsyncResult.isFailure(result) && isUnsupportedServer(result.cause)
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
let cacheWrite = Promise.resolve();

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
    // Writes run in order; a failed one clears the marker so the next publish retries it.
    cacheWrite = cacheWrite
      .then(() => t3Platform().writeCacheFile(CACHE_FILE, cacheJson))
      .catch(() => {
        if (lastCacheJson === cacheJson) lastCacheJson = undefined;
      });
  }
  const payload = {
    theme,
    text: homeWidgetText(resolve),
    widgets: homeWidgetPayloadWidgets(cache),
  };
  t3Platform().setWidgetSnapshot("HomeWidget", JSON.stringify(payload), []);
  void syncHomeWidgetEdits();
}

const decodeEdits = Schema.decodeUnknownOption(Schema.fromJsonString(HomeWidgetEdits));
let syncing = false;
let syncAgain = false;
/** The version each key's taps produced on its server, while the snapshot still shows the old one. */
const ownVersions = new Map<string, { base: string; rev: number; updatedAt: string }>();

/**
 * Sends the phone's toggles and counters to their servers. Taps made against a widget an agent
 * has since rewritten are dropped, as the server would drop them.
 */
export async function syncHomeWidgetEdits(): Promise<void> {
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  try {
    do {
      syncAgain = false;
      await syncHomeWidgetEditsOnce();
    } while (syncAgain);
  } finally {
    syncing = false;
  }
}

async function syncHomeWidgetEditsOnce(): Promise<void> {
  // Until the first publication the cache may not have loaded, and every widget would look gone.
  if (cache === undefined) return;
  let raw: string;
  try {
    raw = t3Platform().readHomeWidgetEdits();
  } catch {
    return;
  }
  const edits = decodeEdits(raw);
  if (edits._tag === "None") return;
  const entries = new Map(homeWidgetPayloadWidgets(cache).map((entry) => [entry.key, entry]));
  const done = new Map<string, number>();
  for (const [key, edit] of Object.entries(edits.value)) {
    const rev = edit.rev ?? 0;
    const entry = entries.get(key);
    const own = ownVersions.get(key);
    const ownVersion = own?.base === edit.base ? own : undefined;
    const sent = ownVersion?.rev === rev;
    if (entry === undefined) {
      done.set(key, rev);
      continue;
    }
    if (entry.updatedAt !== edit.base) {
      // Already in the version the snapshot moved to, or made before an agent rewrite.
      if (ownVersion === undefined || sent) {
        done.set(key, rev);
        continue;
      }
    } else if (sent) {
      continue;
    }
    if (entry.widgetId === undefined || entry.environmentId === undefined) continue;
    const outcome = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.applyHomeWidgetEdits,
      {
        environmentId: entry.environmentId,
        input: {
          id: entry.widgetId,
          // Values are absolute, so resending taps on top of the phone's own version is harmless.
          baseUpdatedAt: ownVersion?.updatedAt ?? edit.base,
          elementCount: entry.elements.length,
          ...homeWidgetEditInput(edit),
        },
      },
      { label: serverEnvironment.applyHomeWidgetEdits.label, reportFailure: false },
    );
    // A failure keeps the taps for the next sync, as when the environment is offline.
    if (outcome._tag !== "Success") continue;
    const { updatedAt } = outcome.value;
    if (updatedAt === undefined) {
      done.set(key, rev);
      continue;
    }
    // Kept until the snapshot catches up, so the widget does not flash back to the old values.
    ownVersions.set(key, { base: edit.base, rev, updatedAt });
    if (entry.updatedAt !== edit.base) done.set(key, rev);
  }
  if (done.size > 0) t3Platform().removeHomeWidgetEdits([...done.keys()], [...done.values()]);
}
