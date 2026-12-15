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
  unsyncedHomeWidgetEdits,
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

/** Environments whose live list loaded, so a widget missing from it was really deleted. */
let liveEnvironments: ReadonlySet<string> = new Set();

export function publishHomeWidgets(
  sources: HomeWidgetSources,
  theme: ReturnType<typeof createWidgetTheme>,
  resolve: MessageResolver,
): void {
  cache = mergeHomeWidgetCache(loadCache(), sources.catalog, sources.environments);
  liveEnvironments = new Set(
    sources.environments.flatMap(({ environmentId, widgets }) =>
      widgets === null ? [] : [environmentId],
    ),
  );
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
/**
 * Per key, the oldest widget version that can show its last send: the version the server
 * returned, or, when the send failed and may still have landed, any newer than the one sent.
 */
const confirmFrom = new Map<string, { readonly version: string; readonly inclusive: boolean }>();

/**
 * Sends the phone's toggles and counters to their servers, which skip taps on elements an agent
 * has since moved or renamed.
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
  // Until the first publication the cache may not have loaded, so widgets cannot be resolved.
  if (cache === undefined) return;
  let raw: string;
  try {
    raw = t3Platform().readHomeWidgetEdits();
  } catch {
    return;
  }
  const edits = decodeEdits(raw);
  if (edits._tag === "None") return;
  // One publication for the whole pass; a newer one asks for another pass.
  const entries = new Map(homeWidgetPayloadWidgets(cache).map((entry) => [entry.key, entry]));
  const live = liveEnvironments;
  const done = new Map<string, number>();
  for (const [key, edit] of Object.entries(edits.value)) {
    const entry = entries.get(key);
    if (entry === undefined) {
      // Widget ids have no slash, so the rest of the key is the environment id.
      if (live.has(key.slice(0, key.lastIndexOf("/")))) done.set(key, edit.rev);
      continue;
    }
    // Only a live list that includes our last send can confirm a tap. A cached one (say, from
    // disk after a restart) or one an agent published mid-send would make a tap that returns an
    // element to that older value look landed, so until then every tap is sent. Versions are
    // ISO timestamps that the server keeps increasing, so they compare as strings.
    const from = confirmFrom.get(key);
    const caughtUp =
      from === undefined ||
      entry.updatedAt > from.version ||
      (from.inclusive && entry.updatedAt === from.version);
    if (caughtUp) confirmFrom.delete(key);
    const fresh = caughtUp && entry.environmentId !== undefined && live.has(entry.environmentId);
    const unsynced = unsyncedHomeWidgetEdits(entry.elements, edit, fresh);
    // Taps stay until the snapshot shows them, so the widget never steps from an older value.
    if (unsynced.items.length === 0 && unsynced.counters.length === 0) {
      done.set(key, edit.rev);
      continue;
    }
    if (entry.widgetId === undefined || entry.environmentId === undefined) continue;
    // Values are absolute, so resending until the snapshot catches up is harmless. A failure,
    // as when the environment is offline, also keeps them for the next pass.
    const outcome = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.applyHomeWidgetEdits,
      { environmentId: entry.environmentId, input: { id: entry.widgetId, ...unsynced } },
      { label: serverEnvironment.applyHomeWidgetEdits.label, reportFailure: false },
    );
    // A failed send may still have been applied (a lost response), so it counts too. Only a
    // success that applied nothing leaves the snapshot current, since nothing moved the version.
    if (outcome._tag === "Failure") {
      confirmFrom.set(key, { version: entry.updatedAt, inclusive: false });
    } else if (outcome.value.updatedAt !== undefined) {
      confirmFrom.set(key, { version: outcome.value.updatedAt, inclusive: true });
    }
  }
  if (done.size > 0) t3Platform().removeHomeWidgetEdits([...done.keys()], [...done.values()]);
}
